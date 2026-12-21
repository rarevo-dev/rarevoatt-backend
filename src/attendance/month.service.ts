import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { localParts, shiftTimes, zonedTime } from '../common/time';
import { LeaveService, requestDates } from '../leave/leave.service';
import { DayKind, ledgerDay, ledgerTotals } from './ledger';
import { sessionsOf, visitsOfDay } from './detection';
import { afterShiftOf, beforeShiftOf, companyRules, resolveRules } from './rules';

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Daily results and totals of a month ("YYYY-MM") for the admin report, the daily breakdown and the employee's app. */
@Injectable()
export class MonthService {
  constructor(private prisma: PrismaService, private leave: LeaveService) {}

  async report(where: any, month: string, now = new Date()) {
    const [y, m] = month.split('-').map(Number), list = await this.range(where, new Date(Date.UTC(y, m - 1, 1)), new Date(Date.UTC(y, m, 0)), now);
    const balance = new Map((await this.leave.report(list.map(e => e.id), y, m)).map(b => [b.employeeId, b]));
    return list.map(e => {
      const b = balance.get(e.id);
      return { ...e, leave: { taken: b ? Math.round((b.used + b.extraPaid + b.lop) * 100) / 100 : 0, leftMonth: b?.closing ?? 0, leftYear: b?.remainingYear ?? 0 } };
    });
  }

  /** One employee's week (Mon-Sun), month or year around `date`: every day, the totals, and for a year the totals of each month. */
  async period(where: any, period: string, date?: string, now = new Date()) {
    const ref = new Date(`${date || localParts(now, 'Asia/Kolkata').date}T00:00:00Z`);
    if (!['week', 'month', 'year'].includes(period) || isNaN(+ref) || ref.getUTCFullYear() < 2020 || ref.getUTCFullYear() > 2099) throw new BadRequestException('Choose the week, month or year');
    const y = ref.getUTCFullYear(), m = ref.getUTCMonth(), monday = ref.getUTCDate() - ((ref.getUTCDay() + 6) % 7);
    const [from, to] = period === 'week' ? [new Date(Date.UTC(y, m, monday)), new Date(Date.UTC(y, m, monday + 6))]
      : period === 'month' ? [new Date(Date.UTC(y, m, 1)), new Date(Date.UTC(y, m + 1, 0))] : [new Date(Date.UTC(y, 0, 1)), new Date(Date.UTC(y, 11, 31))];
    const [e] = await this.range(where, from, to, now, period !== 'year');
    if (!e) return null;
    const months = period !== 'year' ? [] : Array.from({ length: 12 }, (_, i) => {
      const month = `${y}-${String(i + 1).padStart(2, '0')}`;
      return { month, totals: ledgerTotals(e.days.filter(d => d.date.startsWith(month))) };
    });
    return { period, start: iso(from), end: iso(to), joined: e.joinedInMonth ? e.from : null, shift: e.shift, totals: e.totals, days: e.days, months };
  }

  /** Every day from `from` to `to`, and their totals, for each employee. */
  private async range(where: any, from: Date, to: Date, now: Date, withSessions = false) {
    const inMonth = { date: { gte: from, lte: to } };
    const [emps, holidays, company, lopSetting, started] = await Promise.all([
      this.prisma.employee.findMany({ where, orderBy: { name: 'asc' }, include: { shift: true, office: true, department: { select: { name: true } }, records: { where: inMonth, orderBy: { date: 'asc' }, include: { events: { select: { id: true, type: true, at: true, source: true, method: true }, orderBy: { at: 'asc' } }, adjustments: { select: { fromAt: true, toAt: true } } } } } }),
      this.prisma.holiday.findMany({ where: inMonth }), companyRules(this.prisma),
      this.leave.setting<any>('lopFromShortage', true), this.leave.setting<any>('attendanceStart', '2026-12-16'),
    ]);
    const shown = emps.filter(e => e.active || e.records.length), ids = shown.map(e => e.id);
    const [visits, leaves, unsure] = await Promise.all([
      this.prisma.clientVisit.findMany({ where: { employeeId: { in: ids }, status: 'APPROVED', ...inMonth }, select: { employeeId: true, date: true, id: true, client: true, fromAt: true, toAt: true, plannedTo: true, extraTo: true, extraStatus: true, extraReason: true, extraNote: true } }),
      this.prisma.leaveRequest.findMany({ where: { employeeId: { in: ids }, status: 'APPROVED', fromDate: { lte: to }, toDate: { gte: from } }, include: { leaveType: { select: { name: true } } } }),
      // The phone was not seen at the shift end: the leaving time is not known until an admin checks the day.
      this.prisma.attendanceException.findMany({ where: { employeeId: { in: ids }, ...inMonth, kind: 'NO_LOCATION_AT_END', status: 'OPEN' }, select: { employeeId: true, date: true } }),
    ]);
    const asked = withSessions ? await this.prisma.timeCorrection.findMany({ where: { employeeId: { in: ids }, ...inMonth, status: { not: 'CANCELLED' } }, orderBy: { createdAt: 'asc' }, select: { id: true, employeeId: true, date: true, fromAt: true, toAt: true, reason: true, status: true, adminNote: true } }) : [];
    const hol = new Map(holidays.map(h => [iso(h.date), h.name]));

    return shown.map(e => {
      const { rules } = resolveRules(e.shift, company, e.attendanceRules), tz = e.office?.timezone || 'Asia/Kolkata', today = localParts(now, tz).date, shiftEnd = shiftTimes(e.shift).end, trips = visits.filter(v => v.employeeId === e.id);
      const rec = new Map(e.records.map(r => [iso(r.date), r])), uncertain = new Set(unsure.filter(x => x.employeeId === e.id).map(x => iso(x.date)));
      const onLeave = new Map<string, (typeof leaves)[number]>();
      for (const l of leaves) if (l.employeeId === e.id) for (const d of requestDates(l)) if (!onLeave.has(d) || l.kind !== 'WFH') onLeave.set(d, l);
      // Nobody is absent before attendance started, or before they were added.
      const added = e.joinedAt ? localParts(e.joinedAt, e.office?.timezone || 'Asia/Kolkata').date : '', startedOn = added > String(started) ? added : String(started);
      const days = Array.from({ length: Math.round((+to - +from) / 864e5) + 1 }, (_, n) => {
        const d = new Date(+from + n * 864e5), date = iso(d), l = onLeave.get(date), lop = !!l?.lopDates.some(x => iso(x) === date);
        const kind: DayKind = hol.has(date) ? 'HOLIDAY' : (e.shift?.weeklyOffDays ?? [0]).includes(d.getUTCDay()) ? 'OFF' : l && !l.half ? (l.kind === 'WFH' ? 'WFH' : 'LEAVE') : 'WORKDAY';
        const r = rec.get(date), end = zonedTime(date, shiftEnd, tz), went = trips.filter(v => iso(v.date) === date);
        const x = ledgerDay({ afterShift: r ? afterShiftOf(r, r.events, went, r.adjustments ?? [], rules, end) : 0, beforeShift: r ? beforeShiftOf(r, r.events, went, r.adjustments ?? [], rules, zonedTime(date, shiftTimes(e.shift).start, tz)) : 0, date, today, startedOn, kind, leaveLop: lop, leaveHalf: kind === 'WORKDAY' ? l?.half : null, leaveWeight: l?.weight, halfLop: lop, rec: r ?? null, uncertain: uncertain.has(date), rules, lopFromShortage: lopSetting !== false });
        // When they came and left, trip by trip (only where single days are shown).
        const grace = e.shift?.exitDelayMinutes ?? 15, stays = r?.checkIn && (withSessions || went.length) ? sessionsOf(r, r.events, r.needMinutes === 0 ? null : end, grace, now, went) : [];
        const sessions = withSessions && r?.checkIn ? stays.map(s => ({ type: s.type, in: s.in, out: s.out, minutes: s.minutes })) : undefined;
        return { ...x, breakMinutes: r?.breakMinutes ?? 0, sessions, corrections: asked.filter(c => c.employeeId === e.id && iso(c.date) === date), visits: visitsOfDay(stays, went, r?.needMinutes === 0 ? null : end, grace, x.lop), holiday: hol.get(date) ?? null, leave: l && kind !== 'OFF' && kind !== 'HOLIDAY' ? { kind: l.kind, name: l.leaveType?.name ?? null, lop, from: l.leaveFrom, to: l.leaveTo } : null };
      });
      return {
        // Set when the month does not start on the 1st for this person: joined, or attendance began, on that day.
        from: startedOn > iso(from) && startedOn <= iso(to) ? startedOn : null, joinedInMonth: added === startedOn && added > iso(from) && added <= iso(to),
        id: e.id, name: e.name, employeeCode: e.employeeCode, department: e.department?.name ?? null, office: e.office?.name ?? null,
        shift: e.shift && { name: e.shift.name, startTime: e.shift.startTime, endTime: e.shift.endTime }, totals: ledgerTotals(days), days,
      };
    });
  }
}
