import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { localParts } from '../common/time';
import { LeaveService, requestDates } from '../leave/leave.service';
import { DayKind, ledgerDay, ledgerTotals } from './ledger';
import { companyRules, resolveRules } from './rules';

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Daily results and totals of a month ("YYYY-MM") for the admin report, the daily breakdown and the employee's app. */
@Injectable()
export class MonthService {
  constructor(private prisma: PrismaService, private leave: LeaveService) {}

  async report(where: any, month: string, now = new Date()) {
    const [y, m] = month.split('-').map(Number), from = new Date(Date.UTC(y, m - 1, 1)), to = new Date(Date.UTC(y, m, 0));
    const inMonth = { date: { gte: from, lte: to } };
    const [emps, holidays, company, lopSetting, started] = await Promise.all([
      this.prisma.employee.findMany({ where, orderBy: { name: 'asc' }, include: { shift: true, office: true, department: { select: { name: true } }, records: { where: inMonth, orderBy: { date: 'asc' } } } }),
      this.prisma.holiday.findMany({ where: inMonth }), companyRules(this.prisma),
      this.leave.setting<any>('lopFromShortage', true), this.leave.setting<any>('attendanceStart', '2026-12-16'),
    ]);
    const shown = emps.filter(e => e.active || e.records.length), ids = shown.map(e => e.id);
    const [leaves, unsure, balances] = await Promise.all([
      this.prisma.leaveRequest.findMany({ where: { employeeId: { in: ids }, status: 'APPROVED', fromDate: { lte: to }, toDate: { gte: from } }, include: { leaveType: { select: { name: true } } } }),
      // The phone was not seen at the shift end: the leaving time is not known until an admin checks the day.
      this.prisma.attendanceException.findMany({ where: { employeeId: { in: ids }, ...inMonth, kind: 'NO_LOCATION_AT_END', status: 'OPEN' }, select: { employeeId: true, date: true } }),
      this.leave.report(ids, y, m),
    ]);
    const hol = new Map(holidays.map(h => [iso(h.date), h.name])), balance = new Map(balances.map(b => [b.employeeId, b]));

    return shown.map(e => {
      const { rules } = resolveRules(e.shift, company, e.attendanceRules), today = localParts(now, e.office?.timezone || 'Asia/Kolkata').date;
      const rec = new Map(e.records.map(r => [iso(r.date), r])), uncertain = new Set(unsure.filter(x => x.employeeId === e.id).map(x => iso(x.date)));
      const onLeave = new Map<string, (typeof leaves)[number]>();
      for (const l of leaves) if (l.employeeId === e.id) for (const d of requestDates(l)) if (!onLeave.has(d) || l.kind !== 'WFH') onLeave.set(d, l);
      // Nobody is absent before attendance started, or before they were added.
      const added = e.joinedAt ? localParts(e.joinedAt, e.office?.timezone || 'Asia/Kolkata').date : '', startedOn = added > String(started) ? added : String(started);
      const days = Array.from({ length: to.getUTCDate() }, (_, n) => {
        const d = new Date(Date.UTC(y, m - 1, n + 1)), date = iso(d), l = onLeave.get(date), lop = !!l?.lopDates.some(x => iso(x) === date);
        const kind: DayKind = hol.has(date) ? 'HOLIDAY' : (e.shift?.weeklyOffDays ?? [0]).includes(d.getUTCDay()) ? 'OFF' : l && !l.half ? (l.kind === 'WFH' ? 'WFH' : 'LEAVE') : 'WORKDAY';
        const x = ledgerDay({ date, today, startedOn, kind, leaveLop: lop, leaveHalf: kind === 'WORKDAY' ? l?.half : null, halfLop: lop, rec: rec.get(date) ?? null, uncertain: uncertain.has(date), rules, lopFromShortage: lopSetting !== false });
        return { ...x, holiday: hol.get(date) ?? null, leave: l && kind !== 'OFF' && kind !== 'HOLIDAY' ? { kind: l.kind, name: l.leaveType?.name ?? null, lop } : null };
      });
      const b = balance.get(e.id);
      return {
        id: e.id, name: e.name, employeeCode: e.employeeCode, department: e.department?.name ?? null, office: e.office?.name ?? null,
        shift: e.shift && { name: e.shift.name, startTime: e.shift.startTime, endTime: e.shift.endTime }, totals: ledgerTotals(days), days,
        leave: { taken: b ? Math.round((b.used + b.extraPaid + b.lop) * 100) / 100 : 0, leftMonth: b?.closing ?? 0, leftYear: b?.remainingYear ?? 0 },
      };
    });
  }
}
