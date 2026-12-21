import { PrismaClient } from '@prisma/client';
import { lateSettled } from '../common/late.interceptor';
import { hm, shiftTimes } from '../common/time';

/**
 * Attendance rules for one employee: the shift's values, then company settings, then the employee's own overrides
 * (Employee.attendanceRules). A missing override key uses the shift / company value.
 */
export interface DayRules {
  breakMinutes: number;          // allowed break per day
  breakPaid: boolean;            // break within the allowance counts as working time
  maxExitMinutes: number | null; // one exit longer than this alerts (null = never)
  maxExitsPerDay: number | null; // more exits than this alerts (null = no limit)
  exitGraceMinutes: number;      // exits shorter than this are ignored
  exitIsCheckout?: boolean;      // leaving the office = checked out (time out is not work, not paid break); back = checked in again
  minWorkMinutes: number;        // full day
  halfDayMinutes: number;        // below this = half day
  overtimeAfterMin: number;
  coverLate?: boolean;           // late day: after-hours time first fills the full day, only the rest is overtime
}
export interface Rules extends DayRules { overtimeApproval: boolean; overtimeApprovalFrom: string; overtimeMinMinutes: number; lateCoverEvening: boolean; wfhMonthlyLimit: number | null; wfhRequiresCheckIn: boolean }
export type RulesOverride = Partial<Pick<Rules, 'breakMinutes' | 'breakPaid' | 'maxExitMinutes' | 'maxExitsPerDay' | 'wfhMonthlyLimit'>>;

const int = (v: any, max = 1440) => (v === null || v === '' ? null : Number.isFinite(+v) && +v >= 0 ? Math.min(max, Math.round(+v)) : undefined);

/** Cleans an override from a request body or the database. Invalid keys are left out; null means "no limit" where allowed. */
export function cleanRules(b: any): RulesOverride {
  const o: RulesOverride = {};
  if (!b || typeof b !== 'object') return o;
  if ('breakMinutes' in b && int(b.breakMinutes) != null) o.breakMinutes = int(b.breakMinutes)!;
  if ('breakPaid' in b && typeof b.breakPaid === 'boolean') o.breakPaid = b.breakPaid;
  if ('maxExitMinutes' in b && int(b.maxExitMinutes) !== undefined) o.maxExitMinutes = int(b.maxExitMinutes);
  if ('maxExitsPerDay' in b && int(b.maxExitsPerDay, 100) !== undefined) o.maxExitsPerDay = int(b.maxExitsPerDay, 100);
  if ('wfhMonthlyLimit' in b && int(b.wfhMonthlyLimit, 31) !== undefined) o.wfhMonthlyLimit = int(b.wfhMonthlyLimit, 31);
  return o;
}

type ShiftLike = { breakMinutes: number; breakPaid: boolean; maxExitMinutes: number | null; maxExitsPerDay: number | null; exitDelayMinutes: number; minWorkMinutes: number; halfDayMinutes: number; overtimeAfterMin: number } | null | undefined;

export function resolveRules(shift: ShiftLike, company: { wfhMonthlyLimit?: any; wfhRequiresCheckIn?: any; exitIsCheckout?: any; lateCoverEvening?: any; overtimeApproval?: any; overtimeApprovalFrom?: any; overtimeMinMinutes?: any }, override: any): { rules: Rules; base: Rules; override: RulesOverride } {
  const base: Rules = {
    breakMinutes: shift?.breakMinutes ?? 60, breakPaid: shift?.breakPaid ?? true,
    maxExitMinutes: shift ? shift.maxExitMinutes : 30, maxExitsPerDay: shift?.maxExitsPerDay ?? null,
    exitGraceMinutes: shift?.exitDelayMinutes ?? 15,
    minWorkMinutes: shift?.minWorkMinutes ?? 480, halfDayMinutes: shift?.halfDayMinutes ?? 240, overtimeAfterMin: shift?.overtimeAfterMin ?? 540,
    wfhMonthlyLimit: int(company.wfhMonthlyLimit, 31) ?? null, wfhRequiresCheckIn: company.wfhRequiresCheckIn !== false, exitIsCheckout: company.exitIsCheckout !== false, lateCoverEvening: company.lateCoverEvening !== false,
    overtimeApproval: company.overtimeApproval !== false, overtimeApprovalFrom: String(company.overtimeApprovalFrom || '2026-12-19'), overtimeMinMinutes: int(company.overtimeMinMinutes) ?? 15,
  };
  const o = cleanRules(override);
  return { rules: { ...base, ...o }, base, override: o };
}

const COMPANY_KEYS = ['wfhMonthlyLimit', 'wfhRequiresCheckIn', 'exitIsCheckout', 'lateCoverEvening', 'overtimeApproval', 'overtimeApprovalFrom', 'overtimeMinMinutes'];
/** Company-wide rule settings, for resolveRules(). */
export async function companyRules(prisma: Pick<PrismaClient, 'setting'>) {
  return Object.fromEntries((await prisma.setting.findMany({ where: { key: { in: COMPANY_KEYS } } })).map(s => [s.key, s.value as any]));
}

/** Rules for one employee, read from the database. */
export async function loadRules(prisma: Pick<PrismaClient, 'employee' | 'setting'>, employeeId: string) {
  const [e, company] = await Promise.all([
    prisma.employee.findUnique({ where: { id: employeeId }, select: { attendanceRules: true, shift: true } }),
    companyRules(prisma),
  ]);
  return resolveRules(e?.shift, company, e?.attendanceRules);
}

/**
 * Late time of a finished day: how much was made up by staying on (worked hours reaching the full day) and how much
 * is still missing. Nothing for a day that became a full Present day (not late any more), one still open, or one that is no longer a working day (absent, leave, holiday).
 */
export function lateBalance(r: { leaveHalf?: string | null; leaveWeight?: number | null; needMinutes?: number | null; lateMinutes: number; workMinutes: number; status: string; checkIn: Date | null; checkOut: Date | null }, rules: Pick<Rules, 'minWorkMinutes' | 'lateCoverEvening'>) {
  if (!(r.lateMinutes > 0) || !r.checkIn || !r.checkOut || lateSettled(r) || !['LATE', 'HALF_DAY'].includes(r.status)) return { late: 0, madeUp: 0, remaining: 0 };
  const remaining = rules.lateCoverEvening ? Math.min(r.lateMinutes, Math.max(0, forDay(rules, r).minWorkMinutes - r.workMinutes)) : r.lateMinutes;
  return { late: r.lateMinutes, madeUp: r.lateMinutes - remaining, remaining };
}

/** Time worked beyond the full day (8/8 +1h). Read from the worked hours, so days saved under older rules are right too. */
export const overFullDay = (workMinutes: number, rules: Pick<DayRules, 'minWorkMinutes'>) => Math.max(0, workMinutes - rules.minWorkMinutes);

/**
 * Time beyond the full day and whether it counts. With approval on (setting overtimeApproval, from its start date), it
 * waits for the admin unless it is only a few minutes (overtimeMinMinutes). Time that fills the full day is never in
 * here: it always counts. Decided, then more was worked: the admin is asked again.
 */
export function overtimeOf(r: { leaveHalf?: string | null; leaveWeight?: number | null; needMinutes?: number | null; date: Date; checkOut: Date | null; workMinutes: number; overtimeStatus?: string | null; overtimeDecidedMin?: number | null }, rules: Pick<Rules, 'minWorkMinutes' | 'overtimeApproval' | 'overtimeApprovalFrom' | 'overtimeMinMinutes'>) {
  const minutes = overFullDay(r.workMinutes, forDay(rules, r));
  if (!minutes || !rules.overtimeApproval || minutes < rules.overtimeMinMinutes || r.date.toISOString().slice(0, 10) < rules.overtimeApprovalFrom) return { minutes, counted: minutes, status: null };
  const decided = r.overtimeStatus && minutes <= (r.overtimeDecidedMin ?? 0) + 5;
  const status = decided ? (r.overtimeStatus as 'APPROVED' | 'REJECTED') : 'PENDING' as const;
  return { minutes, counted: status === 'APPROVED' ? minutes : 0, status };
}

/** Part of a day on approved leave: 0 = none, 0.5 = half, 0.25 = two of eight hours. */
export const leavePart = (r: { leaveHalf?: string | null; leaveWeight?: number | null }) => (r.leaveHalf ? r.leaveWeight ?? 0.5 : 0);

/**
 * The rules of one day: the hours it needed (kept with a finished day; 0 on a weekly off or holiday), or half the hours
 * with an approved half-day leave. The half-day limit shrinks with it.
 */
export function forDay<T extends Pick<DayRules, 'minWorkMinutes'> & Partial<DayRules>>(rules: T, r: { leaveHalf?: string | null; leaveWeight?: number | null; needMinutes?: number | null }): T {
  const need = r.needMinutes ?? Math.round(rules.minWorkMinutes * (1 - leavePart(r)));
  if (need === rules.minWorkMinutes) return rules;
  return { ...rules, minWorkMinutes: need, ...(rules.halfDayMinutes != null ? { halfDayMinutes: Math.round((rules.halfDayMinutes * need) / (rules.minWorkMinutes || 1)) } : {}) };
}

/** When the leave of a part of the day is (minutes), or null. */
export function leaveSpan(t: { start: number; end: number }, r?: { leaveHalf?: string | null; leaveFrom?: string | null; leaveTo?: string | null } | null) {
  const mid = Math.round((t.start + t.end) / 2);
  if (r?.leaveHalf === 'FIRST') return { start: t.start, end: mid };
  if (r?.leaveHalf === 'SECOND') return { start: mid, end: t.end };
  if (r?.leaveHalf !== 'HOURS' || !r.leaveFrom || !r.leaveTo) return null;
  const at = (x: string) => (hm(x) < t.start && t.end > 1440 ? hm(x) + 1440 : hm(x)); // night shift: after midnight
  return { start: at(r.leaveFrom), end: at(r.leaveTo) };
}

/** From when to when one day of a leave is, in the employee's shift, and how many hours: { from: "14:00", to: "18:00", minutes: 240 }. */
export function leaveTime(r: { half?: string | null; leaveFrom?: string | null; leaveTo?: string | null }, shift?: { startTime: string; endTime: string; minWorkMinutes?: number } | null) {
  const t = shiftTimes(shift), s = r.half ? leaveSpan(t, { leaveHalf: r.half, leaveFrom: r.leaveFrom, leaveTo: r.leaveTo }) : t;
  if (!s) return null;
  const f = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  return { from: f(s.start), to: f(s.end), minutes: r.half ? (s.end - s.start + 1440) % 1440 : shift?.minWorkMinutes ?? s.end - s.start };
}

/** Shift start and end (minutes) someone has to work, without leave at its beginning or end. */
export function workingSpan(t: { start: number; end: number }, r?: Parameters<typeof leaveSpan>[1]) {
  const l = leaveSpan(t, r);
  return { start: l && l.start <= t.start ? Math.max(t.start, l.end) : t.start, end: l && l.end >= t.end ? Math.min(t.end, l.start) : t.end };
}

export interface DayEvent { type: string; at: Date; source?: string | null; method?: string | null }
export interface Exit { out: Date; back: Date | null; minutes: number; visit: boolean; visitMinutes?: number }

/**
 * One day's numbers from its events, up to `end` (check-out time, or now while the day is open).
 * - Breaks: BREAK_START..BREAK_END. Those started by leaving the office area are exits; exits shorter than the
 *   grace are ignored. Time covered by an approved client visit is work, not break.
 * - Extra break = break beyond the allowance. Worked = span minus extra break (paid break) or minus all break.
 * - `manual`: time an admin marked as worked. It is not break (even if the employee was out), and time outside
 *   check-in..end (or a day without check-in) is added to worked time.
 */
export function mergeRanges(list: { fromAt: Date; toAt: Date }[]): [number, number][] {
  const r = list.map(x => [+x.fromAt, +x.toAt] as [number, number]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of r) { const l = out[out.length - 1]; if (l && a <= l[1]) l[1] = Math.max(l[1], b); else out.push([a, b]); }
  return out;
}
const overlapMs = (a: number, b: number, ranges: [number, number][]) => ranges.reduce((t, [x, y]) => t + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);

/** Approved client visits before they checked in at the office: they went to the client first. */
export const visitsBeforeCheckIn = (checkIn: Date | null, visits: { fromAt: Date; toAt: Date }[]) => (!checkIn ? [] : mergeRanges(visits).filter(([a]) => a < +checkIn).map(([a, b]) => ({ from: new Date(a), to: new Date(Math.min(b, +checkIn)) })));

/**
 * Approved client visits after the check-out (they left for the client once the shift was over, or checked out first):
 * their time up to now, without the time they were back in the office (additional hours).
 */
export function visitsAfterCheckOut(events: { type: string; at: Date }[], checkOut: Date | null, visits: { fromAt: Date; toAt: Date }[], now: Date): { from: Date; to: Date; open: boolean }[] {
  if (!checkOut) return [];
  const back: [number, number][] = [];
  let on: number | null = null;
  for (const e of [...events].sort((a, b) => +a.at - +b.at)) {
    if (e.type === 'EXTRA_IN' && on == null) on = +e.at;
    else if (e.type === 'EXTRA_OUT' && on != null) { back.push([on, +e.at]); on = null; }
  }
  if (on != null) back.push([on, Infinity]);
  const out: { from: Date; to: Date; open: boolean }[] = [];
  for (const [a, b] of mergeRanges(visits)) {
    let t = Math.max(a, +checkOut);
    const z = Math.min(b, +now), add = (x: number, y: number) => { if (y - x >= 1000) out.push({ from: new Date(x), to: new Date(y), open: y === +now && b > +now }); };
    for (const [x, y] of back) { if (y <= t || x >= z) continue; add(t, Math.min(x, z)); t = Math.max(t, y); }
    add(t, z);
  }
  return out;
}

export function computeDay(events: DayEvent[], checkIn: Date | null, end: Date | null, visits: { fromAt: Date; toAt: Date }[], r: DayRules, manual: { fromAt: Date; toAt: Date }[] = [], now?: Date) {
  const man = mergeRanges(manual);
  const manualMs = man.reduce((t, [a, b]) => t + b - a, 0);
  if (!checkIn || !end) checkIn = end = null;
  const sorted = [...events].sort((a, b) => +a.at - +b.at);
  const spans: { a: number; b: number; open: boolean; exit: boolean; visitStart: boolean }[] = [];
  const elsewhere: { fromAt: Date; toAt: Date }[] = []; // counted already: extra hours, visits outside check-in and check-out
  let cur: DayEvent | null = null, xStart: number | null = null, extraMs = 0;
  for (const ev of sorted) {
    if (ev.type === 'BREAK_START' && !cur) cur = ev;
    else if (ev.type === 'BREAK_END' && cur) { spans.push({ a: +cur.at, b: end ? Math.min(+ev.at, +end) : +ev.at, open: false, exit: cur.source === 'geofence', visitStart: cur.method === 'visit' }); cur = null; }
    else if (ev.type === 'EXTRA_IN' && xStart == null) xStart = +ev.at;
    else if (ev.type === 'EXTRA_OUT' && xStart != null) { extraMs += +ev.at - xStart; elsewhere.push({ fromAt: new Date(xStart), toAt: ev.at }); xStart = null; }
  }
  if (xStart != null && now && +now > xStart) { extraMs += +now - xStart; elsewhere.push({ fromAt: new Date(xStart), toAt: now }); } // additional hours still running: count up to now
  if (cur && end) spans.push({ a: +cur.at, b: +end, open: true, exit: cur.source === 'geofence', visitStart: cur.method === 'visit' });
  const grace = r.exitGraceMinutes * 60e3;
  let breakMs = 0, visitMs = 0, exitMs = 0, outMs = 0; // outMs: time out of the office (when that counts as checked out)
  const exits: Exit[] = [];
  // Coloured day bar: time away from work, split into approved client visit and break.
  const segments: { from: Date; to: Date; kind: 'visit' | 'break' }[] = [];
  const vr = mergeRanges(visits);
  for (const s of spans) {
    if (s.b <= s.a) continue;
    if (s.exit && !s.open && s.b - s.a < grace) continue; // a short step outside the area
    let v = 0;
    for (const x of visits) v += Math.max(0, Math.min(s.b, +x.toAt) - Math.max(s.a, +x.fromAt));
    v = Math.min(v, s.b - s.a);
    const mo = overlapMs(s.a, s.b, man); // marked as worked by an admin
    const away = Math.max(0, s.b - s.a - v - mo);
    if (s.exit && r.exitIsCheckout) outMs += away; else breakMs += away;
    visitMs += v;
    let t = s.a;
    for (const [x, y] of vr) {
      const a = Math.max(s.a, x), b = Math.min(s.b, y);
      if (b <= a) continue;
      if (a > t) segments.push({ from: new Date(t), to: new Date(a), kind: 'break' });
      segments.push({ from: new Date(a), to: new Date(b), kind: 'visit' });
      t = b;
    }
    if (s.b > t) segments.push({ from: new Date(t), to: new Date(s.b), kind: 'break' });
    if (s.exit) { exitMs += s.b - s.a; exits.push({ out: new Date(s.a), back: s.open ? null : new Date(s.b), minutes: Math.round((s.b - s.a) / 60000), visit: s.visitStart || v > 0, visitMinutes: Math.round(v / 60000) }); }
  }
  const min = (ms: number) => Math.round(ms / 60000);
  const later = visitsAfterCheckOut(sorted, end, visits, now ?? new Date()), apart = [...visitsBeforeCheckIn(checkIn, visits), ...later], laterMin = min(apart.reduce((t, v) => t + +v.to - +v.from, 0)); // at the client without a check-in
  const breakMinutes = min(breakMs), visitMinutes = min(visitMs) + laterMin, extraMinutes = min(extraMs);
  const extraBreakMinutes = Math.max(0, breakMinutes - r.breakMinutes);
  const span = checkIn && end ? Math.max(0, min(+end - +checkIn)) : 0;
  const twice = mergeRanges([...elsewhere, ...apart.map(v => ({ fromAt: v.from, toAt: v.to }))]).reduce((t, [a, b]) => t + overlapMs(a, b, man), 0); // marked by the admin and counted anyway
  const manualOutside = Math.max(0, (checkIn && end ? manualMs - overlapMs(+checkIn, +end, man) : manualMs) - twice);
  const outMinutes = min(outMs);
  const shiftWork = Math.max(0, span - outMinutes - (r.breakPaid ? extraBreakMinutes : breakMinutes) + min(manualOutside));
  const workMinutes = shiftWork + extraMinutes + laterMin; // extra hours (after check-out / additional hours) are part of worked hours
  const halfDay = workMinutes < r.halfDayMinutes;
  return {
    workMinutes, breakMinutes, visitMinutes, extraMinutes, extraBreakMinutes,
    breakAllowed: r.breakMinutes, breakLeft: Math.max(0, r.breakMinutes - breakMinutes), breakPaid: r.breakPaid,
    exitCount: exits.length, exitMinutes: min(exitMs), exits, segments, outMinutes, exitIsCheckout: !!r.exitIsCheckout,
    overtimeMin: overFullDay(workMinutes, r),
    halfDay, shortHours: !halfDay && workMinutes < r.minWorkMinutes,
    lateCovered: !!r.coverLate && workMinutes >= r.minWorkMinutes, // came late, but the full day is worked
    targetMinutes: r.minWorkMinutes, outNow: spans.some(s => s.open && s.exit), manualMinutes: min(manualMs),
  };
}
export type DayNumbers = ReturnType<typeof computeDay>;

/**
 * How many of a day's worked minutes were after the shift end; the rest were in the shift, so both always add up to the
 * worked time. The day is counted again as if it stopped at the shift end (same breaks, trips and visits).
 * A weekly off or holiday has no shift: all of it is outside the shift.
 */
/**
 * How many of a day's worked minutes were before the shift start (came early). Counted as if the day stopped at the
 * shift start. A weekly off or holiday has no shift: 0 here, all of it counts as after the shift.
 */
export function beforeShiftOf(r: { checkIn: Date | null; checkOut: Date | null; workMinutes: number; needMinutes?: number | null }, events: DayEvent[], visits: { fromAt: Date; toAt: Date }[], manual: { fromAt: Date; toAt: Date }[], rules: DayRules, shiftStart: Date, now?: Date) {
  if (!(r.workMinutes > 0) || r.needMinutes === 0 || !r.checkIn || +r.checkIn >= +shiftStart) return 0;
  const end = r.checkOut || now || new Date(), cut = +end < +shiftStart ? end : shiftStart;
  const evs = events.filter(e => +e.at < +cut && !e.type.startsWith('EXTRA')), man = manual.filter(m => +m.fromAt < +cut).map(m => ({ fromAt: m.fromAt, toAt: +m.toAt > +cut ? cut : m.toAt }));
  return Math.min(r.workMinutes, computeDay(evs, r.checkIn, cut, visits, rules, man, cut).workMinutes);
}

export function afterShiftOf(r: { checkIn: Date | null; checkOut: Date | null; workMinutes: number; needMinutes?: number | null }, events: DayEvent[], visits: { fromAt: Date; toAt: Date }[], manual: { fromAt: Date; toAt: Date }[], rules: DayRules, shiftEnd: Date, now?: Date) {
  if (!(r.workMinutes > 0)) return 0;
  if (r.needMinutes === 0) return r.workMinutes;
  const end = r.checkOut || now || null, cut = (d: Date) => (+d > +shiftEnd ? shiftEnd : d);
  const last = Math.max(+(end || 0), ...events.filter(e => e.type.startsWith('EXTRA')).map(e => +(e.type === 'EXTRA_IN' && now ? now : e.at)), ...manual.map(m => +m.toAt), ...visitsAfterCheckOut(events, r.checkOut, visits, now ?? new Date()).map(v => +v.to));
  if (last <= +shiftEnd + 60e3) return 0;
  const evs = events.filter(e => e.type !== 'EXTRA_IN' || +e.at < +shiftEnd).map(e => (e.type === 'EXTRA_OUT' ? { ...e, at: cut(e.at) } : e));
  const started = r.checkIn && end && +r.checkIn < +shiftEnd, man = manual.filter(m => +m.fromAt < +shiftEnd).map(m => ({ fromAt: m.fromAt, toAt: cut(m.toAt) }));
  const inShift = computeDay(evs, started ? r.checkIn : null, started ? cut(end!) : null, visits, rules, man, shiftEnd).workMinutes;
  return Math.min(r.workMinutes, Math.max(0, r.workMinutes - inShift));
}
