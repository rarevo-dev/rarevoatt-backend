import { mergeRanges, visitsAfterCheckOut, visitsBeforeCheckIn } from './rules';

/**
 * Office detection settings. Defaults, then the office's own values, then the shift's. Admin: Office locations / Shifts.
 */
export interface Detection {
  autoExit: boolean;            // leaving the office checks out by itself
  autoReturn: boolean;          // coming back checks in by itself
  afterShift: boolean;          // coming back after the shift counts additional time
  reverifyOnReturn: boolean;    // ask for fingerprint / face on every return (the time counts either way)
  exitConfirmMinutes: number;   // just outside the area: wait this long before it counts as leaving
  entryConfirmMinutes: number;  // back: wait this long before it counts as returned
  maxAccuracyM: number;         // a GPS fix less exact than this can't prove leaving
  retryMinutes: number;         // how often the phone looks while checked in
}
export const DEFAULT_DETECTION: Detection = { autoExit: true, autoReturn: true, afterShift: true, reverifyOnReturn: true, exitConfirmMinutes: 3, entryConfirmMinutes: 0, maxAccuracyM: 100, retryMinutes: 2 };
const LIMITS: Partial<Record<keyof Detection, [number, number]>> = { exitConfirmMinutes: [0, 30], entryConfirmMinutes: [0, 30], maxAccuracyM: [20, 500], retryMinutes: [1, 15] };

/** Keeps only known, valid values; blank = not set here (use the next level). */
export function cleanDetection(b: any): Partial<Detection> {
  const o: any = {};
  if (!b || typeof b !== 'object') return o;
  for (const k of Object.keys(DEFAULT_DETECTION) as (keyof Detection)[]) {
    const v = b[k], lim = LIMITS[k];
    if (lim) { if (v !== null && v !== '' && v !== undefined && Number.isFinite(+v)) o[k] = Math.min(lim[1], Math.max(lim[0], Math.round(+v))); }
    else if (typeof v === 'boolean') o[k] = v;
  }
  return o;
}
export const resolveDetection = (office?: any, shift?: any): Detection => ({ ...DEFAULT_DETECTION, ...cleanDetection(office), ...cleanDetection(shift) });

export type Confidence = 'HIGH' | 'MEDIUM' | 'LOW';
/** How sure an entry or exit is, from independent signals: GPS distance and accuracy, and the office WiFi. */
export function confidenceOf(s: { inside: boolean; outM: number | null; accuracyM?: number | null; onWifi: boolean }): Confidence {
  const gpsInside = s.outM != null && s.outM <= 15;
  if (s.inside) {
    if (s.onWifi) return s.outM == null || gpsInside ? 'HIGH' : 'MEDIUM'; // WiFi and GPS disagree
    if (s.outM == null) return 'LOW';
    return s.accuracyM == null ? 'MEDIUM' : s.accuracyM <= 30 ? 'HIGH' : s.accuracyM <= 100 ? 'MEDIUM' : 'LOW';
  }
  if (s.outM == null) return 'LOW';
  if (s.accuracyM == null) return s.outM > 150 ? 'HIGH' : 'MEDIUM';
  return s.accuracyM > s.outM ? 'LOW' : s.outM > 100 ? 'HIGH' : 'MEDIUM';
}

export interface SessionEvent { id?: string; type: string; at: Date; source?: string | null; method?: string | null; verify?: string | null; confidence?: string | null }
export interface Session { id: string | null; type: 'NORMAL' | 'ADDITIONAL' | 'VISIT'; in: Date; out: Date | null; minutes: number; inSource: string | null; inMethod: string | null; outSource: string | null; outMethod: string | null; verify: string | null; confidence: string | null; automatic: boolean; status: 'OPEN' | 'CLOSED' }

export interface DayPart { kind: 'WORK' | 'VISIT' | 'EXTRA' | 'LEAVE' | 'OUT' | 'LOP' | 'LATE' | 'BREAK' | 'MARKED'; from: Date; to: Date; minutes: number }
/**
 * The day from shift start to end in one line: worked, client visit, additional time, half-day leave, and the time
 * missing in between. Missing time is loss of pay (LOP) once the day is finished below its full hours; otherwise it is
 * just time out. The time from the shift start until they came is LATE. `breaks` (by button) are cut out of the work.
 * Gaps up to `graceMinutes` are left out.
 */
export function dayParts(sessions: Session[], shift: { start: Date; end: Date }, o: { leave?: { from: Date; to: Date } | null; short: boolean; graceMinutes: number; until?: Date; late?: boolean; breaks?: { from: Date; to: Date }[]; marked?: { fromAt: Date; toAt: Date }[] }): DayPart[] {
  const min = (a: Date, b: Date) => Math.round((+b - +a) / 60e3), KIND = { NORMAL: 'WORK', VISIT: 'VISIT', ADDITIONAL: 'EXTRA' } as const;
  const list: DayPart[] = sessions.flatMap(s => {
    const p: DayPart = { kind: KIND[s.type], from: s.in, to: s.out || new Date(+s.in + s.minutes * 60e3), minutes: s.minutes }, out: DayPart[] = [];
    let from = +p.from;
    for (const b of p.kind === 'VISIT' ? [] : o.breaks || []) {
      const a = Math.max(from, +b.from), z = Math.min(+p.to, +b.to);
      if (z - a < 60e3) continue;
      if (a > from) out.push({ ...p, from: new Date(from), to: new Date(a), minutes: min(new Date(from), new Date(a)) });
      out.push({ kind: 'BREAK', from: new Date(a), to: new Date(z), minutes: min(new Date(a), new Date(z)) });
      from = z;
    }
    if (!out.length) return [p];
    if (+p.to > from) out.push({ ...p, from: new Date(from), minutes: min(new Date(from), p.to) });
    return out;
  });
  if (!list.length) return [];
  if (o.leave) list.push({ kind: 'LEAVE', from: o.leave.from, to: o.leave.to, minutes: min(o.leave.from, o.leave.to) });
  list.sort((a, b) => +a.from - +b.from);
  const end = o.until && +o.until < +shift.end ? o.until : shift.end, gaps: DayPart[] = [];
  let at = +shift.start;
  const marked = mergeRanges(o.marked || []);
  const gap = (to: number, first = false) => {
    const z = Math.min(to, +end), put = (kind: DayPart['kind'], x: number, y: number, least: number) => { const a = new Date(x), b = new Date(y); if (min(a, b) > least) gaps.push({ kind, from: a, to: b, minutes: min(a, b) }); };
    let x = at;
    // Time the admin counted as worked is not missing.
    for (const [a, b] of [...marked, [Infinity, Infinity]]) { const m = Math.max(x, Math.min(a, z)), n = Math.min(b, z); put(first && o.late ? 'LATE' : o.short ? 'LOP' : 'OUT', x, m, o.graceMinutes); if (n > m && a < z) { put('MARKED', m, n, 0); x = n; } else x = Math.max(x, m); if (x >= z) break; }
  };
  for (const p of list) { if (+p.from > at) gap(+p.from, at === +shift.start); at = Math.max(at, +p.to); }
  gap(+end);
  return [...list, ...gaps].sort((a, b) => +a.from - +b.from);
}

/** Breaks started by the button (leaving the office is not one of them), up to `end` when still running. */
export function breaksOf(events: SessionEvent[], end: Date) {
  const out: { from: Date; to: Date }[] = [];
  let on: SessionEvent | null = null;
  for (const e of [...events].sort((a, b) => +a.at - +b.at)) {
    if (e.type === 'BREAK_START' && !on) on = e;
    else if (e.type === 'BREAK_END' && on) { if (on.source !== 'geofence') out.push({ from: on.at, to: e.at }); on = null; }
  }
  if (on && on.source !== 'geofence' && +end > +on.at) out.push({ from: on.at, to: end });
  return out;
}

/**
 * The day's separate working sessions, read from its events (nothing is stored twice, so they always match the
 * history). Leaving the office ends a session and coming back starts the next. A session that runs past the shift end
 * is split there: the rest is additional time. Every trip to a client (approved hours) is a session of its own; coming
 * back early ends it at that moment. Breaks taken by button and steps out shorter than the grace stay inside.
 */
export function sessionsOf(rec: { checkIn: Date | null; checkOut: Date | null }, events: SessionEvent[], shiftEnd: Date | null, graceMinutes: number, now = new Date(), visits: { fromAt: Date; toAt: Date }[] = []): Session[] {
  if (!rec.checkIn) return [];
  const evs = [...events].sort((a, b) => +a.at - +b.at), out: Session[] = [];
  const min = (a: Date, b: Date) => Math.max(0, Math.round((+b - +a) / 60e3));
  const push = (a: Date, b: Date | null, i: SessionEvent | undefined, o: SessionEvent | undefined, extra = false) => {
    if (b && +b <= +a) return;
    const base = { id: i?.id ?? null, inSource: i?.source ?? null, inMethod: i?.method ?? null, verify: i?.verify ?? null, confidence: i?.confidence ?? null, automatic: i?.source === 'geofence' || i?.source === 'system' };
    const end = { outSource: o?.source ?? null, outMethod: o?.method ?? null };
    const stop = b || now;
    if (!extra && shiftEnd && +a < +shiftEnd && +stop > +shiftEnd + 60e3) {
      out.push({ ...base, type: 'NORMAL', in: a, out: shiftEnd, minutes: min(a, shiftEnd), outSource: 'system', outMethod: 'shift_end', status: 'CLOSED' });
      out.push({ ...base, ...end, type: 'ADDITIONAL', in: shiftEnd, out: b, minutes: min(shiftEnd, stop), status: b ? 'CLOSED' : 'OPEN' });
      return;
    }
    out.push({ ...base, ...end, type: extra || (shiftEnd && +a >= +shiftEnd) ? 'ADDITIONAL' : 'NORMAL', in: a, out: b, minutes: min(a, stop), status: b ? 'CLOSED' : 'OPEN' });
  };
  // The part of a time away that approved client visits cover.
  const trip = (l: SessionEvent, back: Date | null, b?: SessionEvent) => {
    const until = back || rec.checkOut || now;
    for (const v of visits) {
      const a = new Date(Math.max(+l.at, +v.fromAt)), z = new Date(Math.min(+until, +v.toAt));
      if (+z <= +a) continue;
      const open = !back && !rec.checkOut && +v.toAt > +now;
      out.push({ id: l.id ?? null, type: 'VISIT', in: a, out: open ? null : z, minutes: min(a, z), inSource: l.source ?? null, inMethod: 'visit', outSource: b?.source ?? null, outMethod: b?.method ?? null, verify: null, confidence: l.confidence ?? null, automatic: true, status: open ? 'OPEN' : 'CLOSED' });
    }
  };
  let from: Date | null = rec.checkIn, inEv = evs.find(x => x.type === 'CHECK_IN'), left: SessionEvent | null = null, x: SessionEvent | null = null;
  for (const e of evs) {
    if (rec.checkOut && +e.at > +rec.checkOut && !e.type.startsWith('EXTRA')) continue;
    if (e.type === 'BREAK_START' && e.source === 'geofence' && from && !left) left = e;
    else if (e.type === 'BREAK_END' && left) {
      if (+e.at - +left.at >= graceMinutes * 60e3) { push(from!, left.at, inEv, left); trip(left, e.at, e); from = e.at; inEv = e; }
      left = null;
    } else if (e.type === 'EXTRA_IN' && !x) x = e;
    else if (e.type === 'EXTRA_OUT' && x) { push(x.at, e.at, x, e, true); x = null; }
  }
  if (from) {
    const co = [...evs].reverse().find(e => e.type === 'CHECK_OUT');
    if (left) { push(from, left.at, inEv, left); trip(left, null); } // out now, or left and never came back
    else push(from, rec.checkOut, inEv, rec.checkOut ? co : undefined);
  }
  if (x) push(x.at, null, x, undefined, true);
  for (const v of [...visitsBeforeCheckIn(rec.checkIn, visits).map(v => ({ ...v, open: false })), ...visitsAfterCheckOut(evs, rec.checkOut, visits, now)]) out.push({ id: null, type: 'VISIT', in: v.from, out: v.open ? null : v.to, minutes: min(v.from, v.to), inSource: 'geofence', inMethod: 'visit', outSource: null, outMethod: null, verify: null, confidence: null, automatic: true, status: v.open ? 'OPEN' : 'CLOSED' });
  return out.sort((a, b) => +a.in - +b.in);
}

export interface VisitTime { id?: string; client?: string; status?: string; fromAt: Date; toAt: Date; extraTo?: Date | null; extraStatus?: string | null }
export interface LiveStatus {
  /** OFFICE, BREAK (by button), VISIT (approved, counts as work), VISIT_WAITING (not approved yet), OUT, EXTRA, CHECKED_OUT */
  state: 'OFFICE' | 'BREAK' | 'VISIT' | 'VISIT_WAITING' | 'OUT' | 'EXTRA' | 'CHECKED_OUT';
  since: Date; until: Date | null; client: string | null; visitId: string | null;
  /** OUT: the visit that was over when this began. OFFICE: they are in although a visit is approved for now. */
  after: string | null; visitNow: string | null;
}
/**
 * Where someone is right now, worked out from today's events and visits each time it is asked, so it is also right when
 * the visit was asked for or approved after they left, and when its time is over.
 */
export function liveStatus(rec: { checkIn: Date | null; checkOut: Date | null }, events: SessionEvent[], visits: VisitTime[], shiftEnd: Date | null, now = new Date()): LiveStatus | null {
  if (!rec.checkIn) return null;
  const evs = [...events].sort((a, b) => +a.at - +b.at), of = (state: LiveStatus['state'], since: Date, more: Partial<LiveStatus> = {}): LiveStatus => ({ state, since, until: null, client: null, visitId: null, after: null, visitNow: null, ...more });
  const x = evs.filter(e => e.type.startsWith('EXTRA')).at(-1);
  if (x?.type === 'EXTRA_IN') return of('EXTRA', x.at);
  // Leaving the office counts from the start of an open run; a button break does not hide that they left.
  const last = evs.filter(e => e.type === 'BREAK_START' || e.type === 'BREAK_END').at(-1), out = last?.type === 'BREAK_START' ? last : null;
  if (rec.checkOut) { // left after the shift, or checked out first, and a visit is on now
    const v = visits.filter(v => ['APPROVED', 'PENDING', undefined].includes(v.status) && +v.fromAt <= +now && +now < +v.toAt).sort((a, b) => +(a.status === 'PENDING') - +(b.status === 'PENDING'))[0];
    if (v && !(out?.source === 'geofence')) return of(v.status === 'PENDING' ? 'VISIT_WAITING' : 'VISIT', new Date(Math.max(+rec.checkOut, +v.fromAt)), { until: v.toAt, client: v.client ?? null, visitId: v.id ?? null });
  }
  if (rec.checkOut && !(out?.source === 'geofence' && shiftEnd && +now < +shiftEnd)) return of('CHECKED_OUT', rec.checkOut);
  const open = visits.filter(v => ['APPROVED', 'PENDING', undefined].includes(v.status)), at = (v: VisitTime, to = v.toAt) => +v.fromAt <= +now && +now < +to;
  if (!out) { const v = open.find(v => v.status !== 'PENDING' && at(v)); return of('OFFICE', last?.at ?? rec.checkIn, { visitNow: v?.client ?? null }); }
  if (out.source !== 'geofence') return of('BREAK', out.at);
  const start = (v: VisitTime) => new Date(Math.max(+out.at, +v.fromAt)), info = (v: VisitTime, until: Date) => ({ until, client: v.client ?? null, visitId: v.id ?? null });
  const ok = open.find(v => v.status !== 'PENDING' && at(v));
  if (ok) return of('VISIT', start(ok), info(ok, ok.toAt));
  const ask = open.find(v => v.status === 'PENDING' && at(v));
  if (ask) return of('VISIT_WAITING', start(ask), info(ask, ask.toAt));
  const more = open.find(v => v.extraStatus === 'PENDING' && v.extraTo && at(v, v.extraTo));
  if (more) return of('VISIT_WAITING', new Date(Math.max(+out.at, +more.toAt)), info(more, more.extraTo!));
  const done = open.filter(v => v.status !== 'PENDING' && +v.toAt > +out.at && +v.toAt <= +now).sort((a, b) => +b.toAt - +a.toAt)[0];
  return of('OUT', done ? done.toAt : out.at, { after: done?.client ?? null });
}

export interface DayVisit { id: string; client: string; fromAt: Date; toAt: Date; plannedTo: Date | null; extraTo: Date | null; extraStatus: string | null; extraReason: string | null; extraNote: string | null }
/**
 * The approved visits of a day with how long each ran over: away after its approved end (until they came back, or the
 * shift end), as far as that time is loss of pay. `until` is when the gap ended, to offer as the real end of the visit.
 */
export function visitsOfDay(sessions: Pick<Session, 'type' | 'in' | 'out'>[], visits: DayVisit[], shiftEnd: Date | null, graceMinutes: number, lop: number) {
  let left = lop;
  return [...visits].sort((a, b) => +a.fromAt - +b.fromAt).map(v => {
    const base = { id: v.id, client: v.client, fromAt: v.fromAt, toAt: v.toAt, plannedTo: v.plannedTo, extraTo: v.extraTo, extraStatus: v.extraStatus, extraReason: v.extraReason, extraNote: v.extraNote, over: 0, until: null as Date | null };
    // Stayed until the approved end: a trip that ended with it. Back earlier: nothing ran over.
    const stay = sessions.find(s => s.type === 'VISIT' && s.out && Math.abs(+s.out - +v.toAt) < 60e3);
    if (!stay || !shiftEnd || !(left > 0)) return base;
    const next = sessions.filter(s => +s.in >= +stay.out!).map(s => +s.in), until = Math.min(+shiftEnd, ...next), gap = Math.round((until - +stay.out!) / 60e3);
    if (gap <= graceMinutes) return base;
    const over = Math.min(gap, left);
    left -= over;
    return { ...base, over, until: new Date(until) };
  });
}
