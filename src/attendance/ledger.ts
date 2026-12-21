import { forDay, leavePart, overtimeOf, Rules } from './rules';

/**
 * The one place where a day's result and a month's totals are worked out (whole minutes). Every report reads this.
 *
 *   scheduled = minutes needed that day (0 on a weekly off / holiday, half with half-day leave)
 *   remaining = max(0, scheduled - worked)        extra = max(0, worked - scheduled), counted once approved
 *   balance   = extra - remaining                 lop   = remaining of a Late / Half day, or the whole unpaid day
 *
 * Each date stands alone: time on one day never changes another. Days that are not finished (still working, or the
 * check-out is missing or uncertain) are shown but stay out of all totals until they are settled.
 */
export interface LedgerRecord {
  id: string; date: Date; status: string; statusOverride?: string | null; checkIn: Date | null; checkOut: Date | null; workMinutes: number; visitMinutes?: number; lateMinutes: number;
  leaveHalf?: string | null; leaveWeight?: number | null; leaveUsed?: number | null; needMinutes?: number | null; arrivalLateMin?: number | null; leaveDeduct?: string | null; overtimeStatus?: string | null; overtimeDecidedMin?: number | null;
}
export type DayKind = 'WORKDAY' | 'OFF' | 'HOLIDAY' | 'LEAVE' | 'WFH';
export interface DayInput { date: string; today: string; startedOn: string; kind: DayKind; leaveLop?: boolean; leaveHalf?: string | null; leaveWeight?: number | null; halfLop?: boolean; afterShift?: number; beforeShift?: number; rec: LedgerRecord | null; uncertain?: boolean; rules: Rules; lopFromShortage: boolean }
export interface LedgerDay {
  date: string; kind: DayKind; status: string; state: 'DONE' | 'OPEN' | 'INCOMPLETE' | 'NONE'; leaveHalf: string | null; checkIn: Date | null; checkOut: Date | null;
  scheduled: number; worked: number; late: number; remaining: number; extra: number; extraPending: number; approval: string | null; balance: number; lop: number; lopDays: number; visit: number; leaveDays: number; inShift: number; afterShift: number; beforeShift: number; corrected: boolean; recordId: string | null;
}
const WORKED = ['PRESENT', 'LATE', 'HALF_DAY', 'WFH'];

export function ledgerDay(i: DayInput): LedgerDay {
  const r = i.rec, part = leavePart(i), day = forDay(i.rules, i);
  const o: LedgerDay = {
    date: i.date, kind: i.kind, status: '', state: 'NONE', leaveHalf: r?.leaveHalf ?? i.leaveHalf ?? null, checkIn: r?.checkIn ?? null, checkOut: r?.checkOut ?? null,
    scheduled: 0, worked: 0, late: 0, remaining: 0, extra: 0, extraPending: 0, approval: null, balance: 0, lop: 0, lopDays: 0, visit: r?.visitMinutes || 0, leaveDays: part, inShift: 0, afterShift: 0, beforeShift: 0, corrected: !!r?.statusOverride, recordId: r?.id ?? null,
  };
  const done = (status: string) => { o.status = status; o.state = 'DONE'; return o; };

  if (r && (r.checkIn || (r.workMinutes > 0 && WORKED.includes(r.status)))) {
    o.status = r.status;
    o.worked = r.workMinutes;
    o.afterShift = Math.min(o.worked, i.afterShift || 0); o.beforeShift = Math.min(o.worked - o.afterShift, i.beforeShift || 0); o.inShift = o.worked - o.afterShift - o.beforeShift; // the three add up to worked
    o.late = r.arrivalLateMin ?? r.lateMinutes;
    if (r.checkIn && !r.checkOut) { o.state = i.date < i.today ? 'INCOMPLETE' : 'OPEN'; return o; }
    if (i.uncertain && !r.statusOverride) { o.state = 'INCOMPLETE'; return o; }
    o.state = 'DONE';
    const need = r.needMinutes ?? (i.kind === 'OFF' || i.kind === 'HOLIDAY' ? 0 : day.minWorkMinutes), ot = overtimeOf({ ...r, needMinutes: need }, i.rules);
    o.scheduled = need;
    o.remaining = Math.max(0, need - r.workMinutes);
    o.extra = ot.counted;
    o.approval = ot.status;
    o.extraPending = ot.status === 'PENDING' ? ot.minutes : 0;
    o.balance = o.extra - o.remaining;
    // A day that counts as Present (full hours, within the late allowance, or set by an admin) is excused.
    if (i.lopFromShortage && ['LATE', 'HALF_DAY'].includes(r.status)) o.lop = o.remaining;
    halfUnpaid();
    // Came to work on a full leave day: only the part still used counts as leave (unpaid leave: as loss of pay).
    if (r.leaveUsed != null) { o.leaveDays = r.leaveUsed; if (i.leaveLop) { o.lop += Math.round(i.rules.minWorkMinutes * r.leaveUsed); o.lopDays += r.leaveUsed; } }
    return o;
  }
  if (!r && i.date < i.startedOn) return { ...o, leaveDays: 0 }; // before joining: empty
  if (r?.status === 'HOLIDAY' || (i.kind === 'HOLIDAY' && !r)) return done('HOLIDAY');
  if (i.kind === 'OFF' && !r) return done('OFF');
  if (r?.status === 'LEAVE' || (!r && i.kind === 'LEAVE')) {
    if (r?.leaveDeduct === 'LOP' || i.leaveLop) { o.lop = i.rules.minWorkMinutes; o.lopDays = 1; }
    o.leaveDays = 1;
    return done('LEAVE');
  }
  if (r?.status === 'WFH' || (!r && i.kind === 'WFH')) return i.date > i.today ? { ...o, status: 'WFH' } : done('WFH');
  if (r && WORKED.includes(r.status)) return done(r.status); // set by an admin, without hours
  if (!r && (i.date >= i.today || i.date < i.startedOn)) return o;
  if (r && r.status !== 'ABSENT') return o;
  // Absent: classified as absence, not as a working day with 0 hours. Loss of pay unless a leave was used for it.
  if (r?.leaveDeduct !== 'LEAVE') { o.lop = day.minWorkMinutes; o.lopDays = 1 - part; }
  halfUnpaid();
  return done('ABSENT');

  /** The part of the day on leave was approved as loss of pay. */
  function halfUnpaid() { if (part && i.halfLop) { o.lop += i.rules.minWorkMinutes - day.minWorkMinutes; o.lopDays += part; } }
}

export function ledgerTotals(days: LedgerDay[]) {
  const t = { present: 0, halfDays: 0, absent: 0, lateDays: 0, leaveDays: 0, incomplete: 0, open: 0, scheduled: 0, worked: 0, late: 0, remaining: 0, extra: 0, extraPending: 0, balance: 0, lop: 0, lopDays: 0, visit: 0, inShift: 0, afterShift: 0, beforeShift: 0 };
  for (const d of days) {
    if (d.state === 'INCOMPLETE') t.incomplete++;
    if (d.state === 'OPEN') t.open++;
    if (d.state === 'OPEN' || d.state === 'INCOMPLETE' || (d.state === 'DONE' && WORKED.includes(d.status))) t.present++;
    t.leaveDays += d.leaveDays;
    if (d.state !== 'DONE') continue;
    if (d.status === 'HALF_DAY') t.halfDays++;
    if (d.status === 'LATE') t.lateDays++;
    if (d.status === 'ABSENT') t.absent += 1 - d.leaveDays;
    for (const k of ['scheduled', 'worked', 'late', 'remaining', 'extra', 'extraPending', 'balance', 'lop', 'lopDays', 'visit', 'inShift', 'afterShift', 'beforeShift'] as const) t[k] += d[k];
  }
  return t;
}
export type LedgerTotals = ReturnType<typeof ledgerTotals>;
