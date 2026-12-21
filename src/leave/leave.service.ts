import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { leavePart, loadRules } from '../attendance/rules';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const monthOf = (d: string) => +d.slice(5, 7); // 1..12
export const r2 = (n: number) => Math.round(n * 100) / 100;

/** What a day of this request counts: 1, 0.5 for a half, or the share of the day for some hours. */
export const dayWeight = (r: { half?: string | null; weight?: number | null }) => (r.half ? r.weight ?? 0.5 : 1);
/** "first half", "10:00-12:00" or "" for full days. */
export const partName = (r: { half?: string | null; leaveFrom?: string | null; leaveTo?: string | null }) => (r.half === 'FIRST' ? 'morning' : r.half === 'SECOND' ? 'evening' : r.half === 'HOURS' ? `${r.leaveFrom}-${r.leaveTo}` : '');

/** Every day of a request: the chosen dates, or the from–to range for older requests. */
export function requestDates(r: { dates?: Date[] | null; fromDate: Date; toDate: Date }): string[] {
  if (r.dates?.length) return r.dates.map(iso).sort();
  const out: string[] = [];
  for (let t = +r.fromDate; t <= +r.toDate; t += 864e5) out.push(iso(new Date(t)));
  return out;
}

/**
 * Requests for a calendar: one entry per leave day between `from` and `to`, with fromDate = toDate = that day.
 * The apps fill fromDate–toDate, so separately chosen dates (19, 23, 29) must not be sent as one range.
 */
export function calendarLeaves<T extends { dates?: Date[] | null; fromDate: Date; toDate: Date }>(reqs: T[], from: Date, to: Date): T[] {
  return reqs.flatMap(r => requestDates(r).map(d => new Date(d + 'T00:00:00Z')).filter(d => d >= from && d <= to).map(d => ({ ...r, dates: [d], fromDate: d, toDate: d })));
}

/**
 * The leave pool. `monthly` null = yearly / 12 (divided automatically); a number = that much is added each month
 * until the yearly total is reached. `monthlyLimit` null = no limit.
 */
export interface LeavePolicy { yearly: number; monthly: number | null; monthlyLimit: number | null; carryForward: boolean; carryLimit?: number | null; allowNegative?: boolean; maxNegative?: number | null; monthCredits?: number[] | null }
export type LeavePolicyOverride = Partial<LeavePolicy>;
export const DEFAULT_POLICY: LeavePolicy = { yearly: 14, monthly: null, monthlyLimit: null, carryForward: true, carryLimit: null, allowNegative: false, maxNegative: null };

const num = (v: any) => (v === null || v === '' ? null : Number.isFinite(+v) && +v >= 0 ? +v : undefined);
/** Cleans a policy from a request body or the database. Keys that are missing or invalid are left out. */
export function cleanPolicy(b: any): LeavePolicyOverride {
  const out: LeavePolicyOverride = {};
  if (!b || typeof b !== 'object') return out;
  if ('yearly' in b && num(b.yearly) != null) out.yearly = Math.min(366, num(b.yearly)!);
  if ('monthly' in b && num(b.monthly) !== undefined) out.monthly = num(b.monthly) === null || b.monthly === 'auto' ? null : Math.min(31, num(b.monthly)!);
  if ('monthlyLimit' in b && num(b.monthlyLimit) !== undefined) out.monthlyLimit = num(b.monthlyLimit) === null ? null : Math.min(31, num(b.monthlyLimit)!);
  if ('carryForward' in b && typeof b.carryForward === 'boolean') out.carryForward = b.carryForward;
  if ('carryLimit' in b && num(b.carryLimit) !== undefined) out.carryLimit = num(b.carryLimit) === null ? null : Math.min(366, num(b.carryLimit)!);
  // Days for each month (Jan..Dec), set by the admin; the year's total is their sum. Empty or null = same every month.
  if ('monthCredits' in b) {
    const m = b.monthCredits;
    if (m === null || (Array.isArray(m) && !m.length)) out.monthCredits = null;
    else if (Array.isArray(m) && m.length === 12 && m.every((x: any) => num(x) != null)) { out.monthCredits = m.map((x: any) => Math.min(31, Math.round(num(x)! * 100) / 100)); out.yearly = Math.round(out.monthCredits.reduce((a, x) => a + x, 0) * 100) / 100; }
  }
  if ('maxNegative' in b && num(b.maxNegative) !== undefined) out.maxNegative = num(b.maxNegative) === null ? null : Math.min(366, num(b.maxNegative)!);
  return out;
}

export interface MonthBalance { month: number; accrued: number; carriedIn: number; usable: number; used: number; lop: number; extra: number; wfh: number; adjusted: number; remaining: number; carriedOut: number; lapsed: number }

/**
 * Pure month-by-month balance (full precision; see displayMonths). Each month adds `monthly` (default yearly / 12) from the joining month on, never
 * more than the yearly total in all. Usable = carried in + added, capped by the monthly limit. Unused days move to
 * the next month when carry forward is on; otherwise they lapse.
 */
/** `adjust`: admin adjustments per month (+ adds days, - takes days), added to that month's balance. `opening`: unused days from last year. */
export function computeMonths(p: LeavePolicy, startMonth: number, used: number[], lop: number[] = [], extra: number[] = [], wfh: number[] = [], adjust: number[] = [], opening = 0): MonthBalance[] {
  const monthly = p.monthly ?? p.yearly / 12;
  const months: MonthBalance[] = [];
  let carry = opening, accruedSoFar = 0;
  for (let m = 1; m <= 12; m++) {
    let accrued = 0;
    if (m >= startMonth) {
      accrued = p.monthCredits?.length === 12 ? p.monthCredits[m - 1] : Math.max(0, Math.min(monthly, p.yearly - accruedSoFar)); // the admin's own plan for each month, or the same every month
      if (accrued < 1e-9) accrued = 0;
    }
    accruedSoFar += accrued;
    const adjusted = adjust[m] || 0;
    const pool = carry + accrued + adjusted;
    const usableRaw = p.monthlyLimit != null ? Math.min(pool, p.monthlyLimit) : pool;
    const usable = Math.max(0, usableRaw);
    const u = used[m] || 0;
    const left = pool - u;
    // Unused days carry (or lapse). Below zero is that month's alone: it is loss of pay of that month and the next
    // month starts again from 0 with its own credit (nothing is taken off later months).
    const carriedOut = left < 0 ? 0 : p.carryForward ? (p.carryLimit != null ? Math.min(left, p.carryLimit) : left) : 0;
    months.push({ month: m, accrued, carriedIn: carry, usable, used: u, lop: lop[m] || 0, extra: extra[m] || 0, wfh: wfh[m] || 0, adjusted, remaining: p.allowNegative ? usableRaw - u : Math.max(0, usable - u), carriedOut, lapsed: Math.max(0, left - carriedOut) });
    carry = carriedOut;
  }
  return months;
}

/** Year totals from the months, as seen in month `curMonth` (1..12). */
export function yearTotals(months: MonthBalance[], curMonth: number, allowNegative = false) {
  const sum = (k: keyof MonthBalance) => r2(months.reduce((a, m) => a + (m[k] as number), 0));
  const entitled = r2(sum('accrued') + sum('adjusted')), used = sum('used');
  const opening = months[0].carriedIn, left = months.reduce((a, m) => a + m.accrued + m.adjusted - m.used, opening); // with last year's unused days
  // Days that already lapsed (carry forward off) can't be used any more this year.
  const lapsed = r2(months.filter(m => m.month < curMonth).reduce((a, m) => a + m.lapsed, 0));
  return {
    entitled, opening: r2(opening), used, lapsed, lop: sum('lop'), extraPaid: sum('extra'), wfh: sum('wfh'),
    accruedSoFar: r2(months.filter(m => m.month <= curMonth).reduce((a, m) => a + m.accrued, 0)),
    balance: r2(left - lapsed), // as remainingYear, but below 0 when more was used than there is
    remainingYear: r2(allowNegative ? left - lapsed : Math.max(0, left - lapsed)),
    remainingThisMonth: r2(months[curMonth - 1].remaining),
  };
}

/** Months rounded to 2 decimals for showing (the maths above uses full precision). */
export const displayMonths = (months: MonthBalance[]) => months.map(m => ({ ...m, adjusted: r2(m.adjusted), accrued: r2(m.accrued), carriedIn: r2(m.carriedIn), usable: r2(m.usable), remaining: r2(m.remaining), carriedOut: r2(m.carriedOut), lapsed: r2(m.lapsed) }));

@Injectable()
export class LeaveService {
  constructor(private prisma: PrismaService) {}

  async setting<T>(key: string, def: T): Promise<T> {
    const s = await this.prisma.setting.findUnique({ where: { key } });
    return (s?.value as T) ?? def;
  }

  /** Values of a policy row as a LeavePolicy. */
  static fromRow(r: { yearly: number; monthly: number | null; monthlyLimit: number | null; carryForward: boolean; carryLimit?: number | null; allowNegative?: boolean; maxNegative?: number | null; monthCredits?: number[] | null }): LeavePolicy {
    // Leave beyond the balance is always loss of pay of that month: a policy can not lend days any more.
    return { yearly: r.yearly, monthly: r.monthly, monthlyLimit: r.monthlyLimit, carryForward: r.carryForward, carryLimit: r.carryLimit ?? null, allowNegative: false, maxNegative: r.maxNegative ?? null, monthCredits: r.monthCredits?.length === 12 ? r.monthCredits : null };
  }

  /** The default named policy; created on first use from the old single company policy (Setting "leavePolicy"). */
  async defaultPolicyRow() {
    const row = await this.prisma.leavePolicy.findFirst({ where: { isDefault: true } });
    if (row) return row;
    const old = { ...DEFAULT_POLICY, ...cleanPolicy(await this.setting<any>('leavePolicy', {})) };
    const any = await this.prisma.leavePolicy.findFirst({ orderBy: { createdAt: 'asc' } });
    if (any) return this.prisma.leavePolicy.update({ where: { id: any.id }, data: { isDefault: true } });
    return this.prisma.leavePolicy.upsert({ where: { name: 'Company policy' }, create: { name: 'Company policy', isDefault: true, ...old, monthCredits: old.monthCredits ?? [] }, update: { isDefault: true } });
  }

  /** The default policy's values. */
  async globalPolicy(): Promise<LeavePolicy> {
    return LeaveService.fromRow(await this.defaultPolicyRow());
  }

  /** The employee's named policy (or the default), this employee's own changes, and the result. */
  async policyFor(employeeId: string) {
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, select: { leavePolicy: true, joinedAt: true, leavePolicyRef: true } });
    const row = e?.leavePolicyRef || (await this.defaultPolicyRow());
    const global = LeaveService.fromRow(row);
    const override = cleanPolicy(e?.leavePolicy);
    return { global, override, effective: { ...global, ...override } as LeavePolicy, joinedAt: e?.joinedAt, policyId: row.id, policyName: row.name, assigned: !!e?.leavePolicyRef };
  }

  /** Days that count as leave: not weekly off, not a holiday. */
  async workingDays(employeeId: string, dates: string[]) {
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { shift: true } });
    const off = e?.shift?.weeklyOffDays ?? [0];
    const hol = new Set((await this.prisma.holiday.findMany({ where: { date: { in: dates.map(d => new Date(d + 'T00:00:00Z')) } } })).map(h => iso(h.date)));
    return [...new Set(dates)].sort().filter(d => !off.includes(new Date(d + 'T00:00:00Z').getUTCDay()) && !hol.has(d));
  }

  /** Full leave days the employee worked on anyway: how much of the leave is still used (0, 0.5 or 1). */
  private async workedOnLeave(employeeId: string, from: Date, to: Date) {
    const rows = await this.prisma.attendanceRecord.findMany({ where: { employeeId, leaveUsed: { not: null }, date: { gte: from, lte: to } }, select: { date: true, leaveUsed: true } });
    return new Map(rows.filter(r => r.leaveUsed != null).map(r => [iso(r.date), r.leaveUsed!]));
  }

  /** Per month (1..12) of a year: paid leave used, loss of pay, extra paid days and work-from-home days. */
  private async byMonth(employeeId: string, year: number, excludeRequestId?: string | string[]) {
    const from = new Date(Date.UTC(year, 0, 1)), to = new Date(Date.UTC(year, 11, 31));
    const reqs = await this.prisma.leaveRequest.findMany({ where: { employeeId, status: 'APPROVED', fromDate: { lte: to }, toDate: { gte: from }, id: excludeRequestId ? { notIn: [excludeRequestId].flat() } : undefined } });
    const used = Array(13).fill(0), lop = Array(13).fill(0), extra = Array(13).fill(0), wfh = Array(13).fill(0);
    const worked = await this.workedOnLeave(employeeId, from, to);
    for (const r of reqs) {
      const lopSet = new Set((r.lopDates || []).map(iso));
      const days = (await this.workingDays(employeeId, requestDates(r))).filter(d => d.startsWith(String(year)));
      for (const d of days) {
        const m = monthOf(d), w = r.half ? dayWeight(r) : worked.get(d) ?? 1; // came to work that day: the leave is given back
        if (r.kind === 'WFH') wfh[m]++;
        else if (lopSet.has(d)) lop[m] += w;
        else if (r.kind === 'EXTRA') extra[m] += w;
        else used[m] += w;
      }
    }
    // Absent days that used a leave come out of the pool; absent loss-of-pay days are counted separately.
    const abs = await this.prisma.attendanceRecord.findMany({ where: { employeeId, status: 'ABSENT', leaveDeduct: 'LEAVE', date: { gte: from, lte: to } }, select: { date: true, leaveHalf: true, leaveWeight: true } });
    for (const a of abs) used[monthOf(iso(a.date))] += 1 - leavePart(a); // the rest is leave already
    return { used, lop, extra, wfh };
  }

  /**
   * Months of a year. Every year starts fresh on 1 January: what is left (or owed) in December ends there. Within the
   * year, unused days move to the next month when carry forward is on. `lastYearUsed`: days of the same request
   * that fall in last year.
   */
  async balance(employeeId: string, year: number, extraUsed: Record<number, number> = {}, excludeRequestId?: string | string[], lastYearUsed = 0): Promise<MonthBalance[]> {
    const { effective, joinedAt } = await this.policyFor(employeeId);
    // Leave builds up from the month the company started using RarevoAtt (Setting "leaveStart", default 2026-12):
    // that year only from that month (2026: December's 1.17), every later year from January.
    // Someone who joined later: from their joining month on (that month's credit in full).
    const company = String(await this.setting<any>('leaveStart', '2026-12')), joined = joinedAt ? iso(new Date(+joinedAt + 330 * 6e4)).slice(0, 7) : '';
    const start = joined > company ? joined : company;
    const sy = +start.slice(0, 4) || 2026, sm = +start.slice(5, 7) || 1;
    const startMonth = year < sy ? 13 : year === sy ? sm : 1;
    const { used, lop, extra, wfh } = await this.byMonth(employeeId, year, excludeRequestId);
    for (const [m, n] of Object.entries(extraUsed)) used[+m] += n;
    const adjust = Array(13).fill(0);
    for (const a of await this.prisma.leaveAdjustment.findMany({ where: { employeeId, year } })) { if (a.kind === 'TAKEN') used[a.month] += a.days; else adjust[a.month] += a.days; }
    const opening = 0; // nothing moves into a new year
    return computeMonths(effective, startMonth, used, lop, extra, wfh, adjust, opening);
  }

  /** Splits days into paid (from the pool) and loss of pay, using what each month still allows. */
  async split(employeeId: string, dates: string[], excludeRequestId?: string | string[], weight: number | ((date: string) => number) = 1) {
    const days = await this.workingDays(employeeId, dates);
    const paid: string[] = [], lop: string[] = [];
    const { effective: pol } = await this.policyFor(employeeId);
    // A day (or half day: weight 0.5) is paid when the month has that much left, or (negative balance allowed) when it stays above the limit.
    const of = (d: string) => (typeof weight === 'number' ? weight : weight(d));
    const canPay = (rem: number, w: number) => rem >= w - 1e-9 || (!!pol.allowNegative && rem - w >= -(pol.maxNegative ?? Infinity) - 1e-9);
    const byYear = new Map<number, string[]>();
    for (const d of days) byYear.set(+d.slice(0, 4), [...(byYear.get(+d.slice(0, 4)) || []), d]);
    let before = 0; // paid days of this request in the year before
    for (const [year, ds] of [...byYear].sort((a, b) => a[0] - b[0])) {
      const extra: Record<number, number> = {};
      for (const d of ds) {
        const months = await this.balance(employeeId, year, extra, excludeRequestId, before);
        const m = monthOf(d);
        if (canPay(months[m - 1].remaining, of(d))) { paid.push(d); extra[m] = (extra[m] || 0) + of(d); } else lop.push(d);
      }
      before = Object.values(extra).reduce((a, n) => a + n, 0);
    }
    return { days, paid, lop };
  }

  /**
   * Absent day: takes one leave when the month still has one; otherwise loss of pay (that month's alone).
   */
  async absenceDeduct(employeeId: string, date: Date): Promise<'LEAVE' | 'LOP'> {
    if (!(await this.setting('absentUsesLeave', true))) return 'LOP';
    const [months, { effective: pol }] = await Promise.all([this.balance(employeeId, date.getUTCFullYear()), this.policyFor(employeeId)]);
    const rem = months[date.getUTCMonth()].remaining;
    return rem >= 1 - 1e-9 || (pol.allowNegative && rem - 1 >= -(pol.maxNegative ?? Infinity) - 1e-9) ? 'LEAVE' : 'LOP';
  }

  private curMonth(year: number) {
    const now = new Date();
    return now.getUTCFullYear() === year ? now.getUTCMonth() + 1 : now.getUTCFullYear() > year ? 12 : 1;
  }

  /**
   * Work-from-home days of a month (1..12): approved and waiting, against the monthly limit (null = no limit).
   * Counts working days of WFH requests; excludeRequestId leaves one request out.
   */
  async wfhMonth(employeeId: string, year: number, month: number, excludeRequestId?: string | string[]) {
    const from = new Date(Date.UTC(year, month - 1, 1)), to = new Date(Date.UTC(year, month, 0));
    const [reqs, { rules }] = await Promise.all([
      this.prisma.leaveRequest.findMany({ where: { employeeId, kind: 'WFH', status: { in: ['APPROVED', 'PENDING'] }, fromDate: { lte: to }, toDate: { gte: from }, id: excludeRequestId ? { notIn: [excludeRequestId].flat() } : undefined } }),
      loadRules(this.prisma, employeeId),
    ]);
    let approved = 0, pending = 0;
    const key = `${year}-${String(month).padStart(2, '0')}`;
    for (const r of reqs) {
      const n = (await this.workingDays(employeeId, requestDates(r))).filter(d => d.startsWith(key)).length;
      if (r.status === 'APPROVED') approved += n; else pending += n;
    }
    const limit = rules.wfhMonthlyLimit;
    return { limit, used: approved, pending, left: limit == null ? null : Math.max(0, limit - approved - pending) };
  }

  /**
   * Line-by-line ledger of a year, with a running balance: monthly credits, admin adjustments, approved leave days,
   * absent days that used a leave, loss-of-pay days (no change), lapses, and what moves to the next year.
   */
  async ledger(employeeId: string, year: number) {
    const from = new Date(Date.UTC(year, 0, 1)), to = new Date(Date.UTC(year, 11, 31));
    const [months, reqs, absents, adjustments, { effective }] = await Promise.all([
      this.balance(employeeId, year),
      this.prisma.leaveRequest.findMany({ where: { employeeId, status: 'APPROVED', kind: { not: 'WFH' }, fromDate: { lte: to }, toDate: { gte: from } }, include: { leaveType: true } }),
      this.prisma.attendanceRecord.findMany({ where: { employeeId, status: 'ABSENT', date: { gte: from, lte: to } }, select: { date: true, leaveDeduct: true, leaveHalf: true, leaveWeight: true } }),
      this.prisma.leaveAdjustment.findMany({ where: { employeeId, year }, orderBy: { createdAt: 'asc' } }),
      this.policyFor(employeeId),
    ]);
    const cur = this.curMonth(year), now = new Date(), worked = await this.workedOnLeave(employeeId, from, to);
    const lastMonth = year < now.getUTCFullYear() ? 12 : year > now.getUTCFullYear() ? 0 : cur;
    type Line = { date: string; kind: string; label: string; days: number; ref?: string };
    const lines: Line[] = [];
    const ym = (m: number) => `${year}-${String(m).padStart(2, '0')}`;
    if (lastMonth > 0 && months[0].carriedIn > 1e-9) lines.push({ date: `${year}-01-01`, kind: 'CREDIT', label: `Unused leave from ${year - 1}`, days: months[0].carriedIn });
    for (const mb of months) {
      if (mb.month > lastMonth) break;
      if (mb.accrued) lines.push({ date: `${ym(mb.month)}-01`, kind: 'CREDIT', label: `Monthly credit (${effective.yearly} a year)`, days: mb.accrued });
    }
    for (const a of adjustments) lines.push(a.kind === 'TAKEN' ? { date: `${ym(a.month)}-01`, kind: 'TAKEN', label: `Leave taken (set by admin): ${a.reason}`, days: -a.days, ref: a.id } : { date: `${ym(a.month)}-01`, kind: 'ADJUST', label: `Adjusted by admin: ${a.reason}`, days: a.days, ref: a.id });
    for (const r of reqs) {
      const lopSet = new Set((r.lopDates || []).map(iso));
      for (const d of (await this.workingDays(employeeId, requestDates(r))).filter(x => x.startsWith(String(year)))) {
        const w = r.half ? dayWeight(r) : worked.get(d) ?? 1, name = (r.half ? `${r.half === 'HOURS' ? partName(r) : `Half day (${partName(r)})`}: ` : w < 1 ? (w ? 'Came for half the day: ' : 'Came to work, leave given back: ') : '') + (r.kind === 'EXTRA' ? `Extra leave (${r.leaveType?.name || 'Other'})` : r.leaveType?.name || 'Leave');
        if (lopSet.has(d)) lines.push({ date: d, kind: 'LOP', label: `${name}: loss of pay`, days: 0, ref: r.id });
        else if (r.kind === 'EXTRA') lines.push({ date: d, kind: 'EXTRA', label: `${name}: paid, not from the balance`, days: 0, ref: r.id });
        else lines.push({ date: d, kind: 'LEAVE', label: name, days: -w, ref: r.id });
      }
    }
    for (const a of absents) lines.push(a.leaveDeduct === 'LEAVE' ? { date: iso(a.date), kind: 'ABSENT', label: a.leaveHalf ? 'Absent for the rest of the day' : 'Absent: one leave used', days: leavePart(a) - 1 } : { date: iso(a.date), kind: 'LOP', label: 'Absent: loss of pay', days: 0 });
    for (const mb of months) if (mb.month < lastMonth && mb.lapsed > 1e-9) lines.push({ date: `${ym(mb.month)}-${new Date(Date.UTC(year, mb.month, 0)).getUTCDate()}`, kind: 'LAPSE', label: 'Unused days lapsed (carry forward off)', days: -mb.lapsed });
    const order: Record<string, number> = { CREDIT: 0, ADJUST: 1, TAKEN: 1, LEAVE: 2, EXTRA: 2, ABSENT: 2, LOP: 2, LAPSE: 3, YEAR_END: 4 };
    lines.sort((x, y) => x.date.localeCompare(y.date) || order[x.kind] - order[y.kind]);
    let bal = 0;
    const out = lines.map(l => { bal += l.days; return { ...l, days: r2(l.days), balance: r2(bal) }; });
    // Year end: the year closes at 0. Unused days lapse; days owed are not taken into the new year.
    if (lastMonth === 12 && year < now.getUTCFullYear() && Math.abs(bal) > 1e-9) out.push({ date: `${year}-12-31`, kind: 'YEAR_END', label: bal > 0 ? `Year end: unused leave lapses. ${year + 1} starts fresh` : `Year end: ${year + 1} starts fresh at 0`, days: r2(-bal), balance: 0 });
    return { year, policy: effective, lines: out, balance: out.length ? out[out.length - 1].balance : 0 };
  }

  /** All employees' leave for a month (1..12) or the whole year (month 0): credited, used, LOP, balance. */
  async report(employeeIds: string[], year: number, month: number) {
    const rows = [];
    for (const id of employeeIds) {
      const [months, { effective: pol }] = await Promise.all([this.balance(id, year), this.policyFor(id)]);
      const sel = month ? months.filter(m => m.month === month) : months;
      const pick = month ? months[month - 1] : null;
      const sum = (k: keyof MonthBalance) => r2(sel.reduce((a, m) => a + (m[k] as number), 0));
      const t = yearTotals(months, month || this.curMonth(year), !!pol.allowNegative), lopDays = r2(sum('lop') + (await this.absentLop(id, year, month)));
      rows.push({
        employeeId: id, credited: r2(sum('accrued') + sum('adjusted')), adjusted: sum('adjusted'), used: sum('used'), lop: sum('lop'), extraPaid: sum('extra'), wfh: sum('wfh'),
        opening: pick ? r2(pick.carriedIn) : 0, closing: pick ? r2(pick.carriedIn + pick.accrued + pick.adjusted - pick.used) : t.balance, remainingYear: t.balance,
        // Days beyond the balance: shown as minus, e.g. -2, and as loss of pay of that month. The next month starts at 0.
        lopDays, shown: pick ? r2(pick.carriedIn + pick.accrued + pick.adjusted - pick.used - lopDays) : null,
      });
    }
    return rows;
  }

  /** Absent days of a month (0 = the year) that were loss of pay because no leave was left. */
  async absentLop(employeeId: string, year: number, month = 0) {
    const from = new Date(Date.UTC(year, month ? month - 1 : 0, 1)), to = new Date(Date.UTC(year, month || 12, 0));
    const rows = await this.prisma.attendanceRecord.findMany({ where: { employeeId, status: 'ABSENT', leaveDeduct: { not: 'LEAVE' }, date: { gte: from, lte: to } }, select: { leaveHalf: true, leaveWeight: true } });
    return r2(rows.reduce((n, a) => n + 1 - leavePart(a), 0));
  }

  /** Short balance for lists (employee cards). */
  async brief(employeeId: string, year: number) {
    const [{ effective, override, policyId, policyName }, months] = await Promise.all([this.policyFor(employeeId), this.balance(employeeId, year)]);
    const t = yearTotals(months, this.curMonth(year), !!effective.allowNegative);
    return { employeeId, policyId, policyName, yearly: effective.yearly, monthly: r2(effective.monthly ?? effective.yearly / 12), custom: Object.keys(override).length > 0, entitled: t.entitled, used: t.used, remainingYear: t.remainingYear, balance: t.balance, remainingThisMonth: t.remainingThisMonth, lop: t.lop };
  }

  /** Yearly overview for the employee app and the admin profile. */
  async summary(employeeId: string, year: number) {
    const from = new Date(Date.UTC(year, 0, 1)), to = new Date(Date.UTC(year, 11, 31));
    const [{ effective, override, global, policyName }, months, holidays, absent, pendingReqs, approved] = await Promise.all([
      this.policyFor(employeeId), this.balance(employeeId, year),
      this.prisma.holiday.findMany({ where: { date: { gte: from, lte: to } }, orderBy: { date: 'asc' } }),
      this.prisma.attendanceRecord.findMany({ where: { employeeId, status: 'ABSENT', date: { gte: from, lte: to } }, select: { leaveDeduct: true, leaveHalf: true, leaveWeight: true } }),
      this.prisma.leaveRequest.count({ where: { employeeId, status: 'PENDING' } }),
      this.prisma.leaveRequest.findMany({ where: { employeeId, status: 'APPROVED', kind: { not: 'WFH' }, fromDate: { lte: to }, toDate: { gte: from } }, include: { leaveType: true } }),
    ]);
    const cur = this.curMonth(year);
    const t = yearTotals(months, cur, !!effective.allowNegative);
    const days = (l: { leaveHalf: string | null; leaveWeight: number | null }[]) => r2(l.reduce((n, a) => n + 1 - leavePart(a), 0));
    const absentDays = days(absent), absentLop = days(absent.filter(a => a.leaveDeduct !== 'LEAVE'));
    const byReason: Record<string, number> = {};
    for (const r of approved) byReason[r.leaveType?.name || 'Leave'] = (byReason[r.leaveType?.name || 'Leave'] || 0) + r.paidDays;
    const monthly = r2(effective.monthly ?? effective.yearly / 12);
    const wfhNow = await this.wfhMonth(employeeId, year, cur);
    return {
      wfh: { ...wfhNow, month: cur, year: t.wfh },
      year, currentMonth: cur,
      policy: { ...effective, monthlyAccrual: monthly, custom: Object.keys(override).length > 0, override, global, name: policyName },
      yearly: effective.yearly, entitled: t.entitled, accruedSoFar: t.accruedSoFar, opening: t.opening, used: t.used, lapsed: t.lapsed,
      remainingYear: t.remainingYear, remainingThisMonth: t.remainingThisMonth, balance: t.balance, closing: r2(months[cur - 1].carriedIn + months[cur - 1].accrued + months[cur - 1].adjusted - months[cur - 1].used),
      // This month with the days beyond the balance as minus (they are loss of pay of this month).
      monthLop: r2(months[cur - 1].lop + (await this.absentLop(employeeId, year, cur))),
      extraPaid: t.extraPaid, wfhDays: t.wfh, requestLop: t.lop,
      holidays: holidays.length, holidayList: holidays.map(h => ({ name: h.name, date: iso(h.date) })),
      pendingRequests: pendingReqs, byReason,
      absentDays, absentUsedLeave: absentDays - absentLop, absentLop,
      months: displayMonths(months),
      // Kept for app versions before the single pool.
      types: [{ id: 'pool', name: 'Leave', yearly: effective.yearly, monthly, monthlyLimit: effective.monthlyLimit, carryForward: effective.carryForward, forAbsence: true, used: t.used, lop: t.lop, remainingThisMonth: t.remainingThisMonth, remainingYear: t.remainingYear, months: displayMonths(months) }],
      totalYearly: effective.yearly, totalUsed: t.used, totalLop: t.lop + absentLop,
    };
  }
}
