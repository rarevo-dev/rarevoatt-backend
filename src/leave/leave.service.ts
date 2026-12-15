import { Injectable } from '@nestjs/common';
import { LeaveType } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const monthOf = (d: string) => +d.slice(5, 7); // 1..12

/** Every day of a request: the chosen dates, or the from–to range for older requests. */
export function requestDates(r: { dates?: Date[] | null; fromDate: Date; toDate: Date }): string[] {
  if (r.dates?.length) return r.dates.map(iso).sort();
  const out: string[] = [];
  for (let t = +r.fromDate; t <= +r.toDate; t += 864e5) out.push(iso(new Date(t)));
  return out;
}

export interface MonthBalance { month: number; accrued: number; carriedIn: number; usable: number; used: number; lop: number; remaining: number; carriedOut: number }

/**
 * Leave balance, month by month: the yearly days are split equally over the months (from the joining month).
 * Unused days move to the next month when the type carries forward; a monthly limit caps what one month can use.
 * Used = paid days of approved leave + absent days that used a leave (absence type only).
 */
@Injectable()
export class LeaveService {
  constructor(private prisma: PrismaService) {}

  async setting<T>(key: string, def: T): Promise<T> {
    const s = await this.prisma.setting.findUnique({ where: { key } });
    return (s?.value as T) ?? def;
  }

  /** Days that count as leave: not weekly off, not a holiday. */
  async workingDays(employeeId: string, dates: string[]) {
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { shift: true } });
    const off = e?.shift?.weeklyOffDays ?? [0];
    const hol = new Set((await this.prisma.holiday.findMany({ where: { date: { in: dates.map(d => new Date(d + 'T00:00:00Z')) } } })).map(h => iso(h.date)));
    return [...new Set(dates)].sort().filter(d => !off.includes(new Date(d + 'T00:00:00Z').getUTCDay()) && !hol.has(d));
  }

  /** Paid leave used per month (1..12) in a year, from approved requests and absent days. */
  private async usedByMonth(employeeId: string, type: LeaveType, year: number, excludeRequestId?: string) {
    const from = new Date(Date.UTC(year, 0, 1)), to = new Date(Date.UTC(year, 11, 31));
    const reqs = await this.prisma.leaveRequest.findMany({ where: { employeeId, leaveTypeId: type.id, status: 'APPROVED', fromDate: { lte: to }, toDate: { gte: from }, id: excludeRequestId ? { not: excludeRequestId } : undefined } });
    const used = Array(13).fill(0), lop = Array(13).fill(0);
    for (const r of reqs) {
      const lopSet = new Set((r.lopDates || []).map(iso));
      const days = await this.workingDays(employeeId, requestDates(r));
      for (const d of days) if (d.startsWith(String(year))) (lopSet.has(d) ? lop : used)[monthOf(d)]++;
    }
    if (type.forAbsence) {
      const abs = await this.prisma.attendanceRecord.findMany({ where: { employeeId, status: 'ABSENT', leaveDeduct: 'LEAVE', date: { gte: from, lte: to } }, select: { date: true } });
      for (const a of abs) used[monthOf(iso(a.date))]++; // absent loss-of-pay days are counted separately
    }
    return { used, lop };
  }

  async balance(employeeId: string, type: LeaveType, year: number, extraUsed: Record<number, number> = {}, excludeRequestId?: string) {
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, select: { joinedAt: true } });
    const startMonth = e && e.joinedAt.getUTCFullYear() === year ? e.joinedAt.getUTCMonth() + 1 : e && e.joinedAt.getUTCFullYear() > year ? 13 : 1;
    const monthly = type.daysYear / 12;
    const { used, lop } = await this.usedByMonth(employeeId, type, year, excludeRequestId);
    const months: MonthBalance[] = [];
    let carry = 0;
    for (let m = 1; m <= 12; m++) {
      const accrued = m >= startMonth ? monthly : 0;
      const pool = carry + accrued;
      const usable = type.monthlyLimit != null ? Math.min(pool, type.monthlyLimit) : pool;
      const u = used[m] + (extraUsed[m] || 0);
      const remaining = Math.max(0, usable - u);
      const left = pool - u;
      const carriedOut = type.carryForward ? Math.max(0, left) : 0;
      months.push({ month: m, accrued: r2(accrued), carriedIn: r2(carry), usable: r2(usable), used: u, lop: lop[m], remaining: r2(remaining), carriedOut: r2(carriedOut) });
      carry = carriedOut;
    }
    return months;
  }

  /** Splits days into paid and loss-of-pay, using what each month still allows. */
  async split(employeeId: string, leaveTypeId: string, dates: string[], excludeRequestId?: string) {
    const type = await this.prisma.leaveType.findUniqueOrThrow({ where: { id: leaveTypeId } });
    const days = await this.workingDays(employeeId, dates);
    const paid: string[] = [], lop: string[] = [];
    const byYear = new Map<number, string[]>();
    for (const d of days) byYear.set(+d.slice(0, 4), [...(byYear.get(+d.slice(0, 4)) || []), d]);
    for (const [year, ds] of byYear) {
      const extra: Record<number, number> = {};
      for (const d of ds) {
        const months = await this.balance(employeeId, type, year, extra, excludeRequestId);
        const m = monthOf(d);
        if (months[m - 1].remaining >= 1) { paid.push(d); extra[m] = (extra[m] || 0) + 1; } else lop.push(d);
      }
    }
    return { type, days, paid, lop };
  }

  /** Absent day: use one leave of the absence type if the month still allows it, otherwise loss of pay. */
  async absenceDeduct(employeeId: string, date: Date): Promise<'LEAVE' | 'LOP'> {
    if (!(await this.setting('absentUsesLeave', true))) return 'LOP';
    const type = await this.prisma.leaveType.findFirst({ where: { forAbsence: true } });
    if (!type) return 'LOP';
    const months = await this.balance(employeeId, type, date.getUTCFullYear());
    return months[date.getUTCMonth()].remaining >= 1 ? 'LEAVE' : 'LOP';
  }

  /** Yearly overview for the employee app and the admin profile. */
  async summary(employeeId: string, year: number) {
    const [types, holidays, absent, pendingReqs] = await Promise.all([
      this.prisma.leaveType.findMany({ orderBy: { name: 'asc' } }),
      this.prisma.holiday.count({ where: { date: { gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31)) } } }),
      this.prisma.attendanceRecord.findMany({ where: { employeeId, status: 'ABSENT', date: { gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31)) } }, select: { leaveDeduct: true } }),
      this.prisma.leaveRequest.count({ where: { employeeId, status: 'PENDING' } }),
    ]);
    const now = new Date(), curMonth = now.getUTCFullYear() === year ? now.getUTCMonth() + 1 : now.getUTCFullYear() > year ? 12 : 1;
    const out = [];
    let lopTotal = 0;
    for (const t of types) {
      const months = await this.balance(employeeId, t, year);
      const used = months.reduce((a, m) => a + m.used, 0), lop = months.reduce((a, m) => a + m.lop, 0);
      lopTotal += lop;
      out.push({
        id: t.id, name: t.name, yearly: t.daysYear, monthly: r2(t.daysYear / 12), monthlyLimit: t.monthlyLimit, carryForward: t.carryForward, forAbsence: t.forAbsence,
        used, lop, remainingThisMonth: months[curMonth - 1].remaining, remainingYear: r2(Math.max(0, t.daysYear - used)), months,
      });
    }
    const absentLop = absent.filter(a => a.leaveDeduct !== 'LEAVE').length;
    return {
      year, holidays, types: out, pendingRequests: pendingReqs,
      absentDays: absent.length, absentUsedLeave: absent.length - absentLop, absentLop,
      totalYearly: types.reduce((a, t) => a + t.daysYear, 0), totalUsed: out.reduce((a, t) => a + t.used, 0),
      totalLop: lopTotal + absentLop,
    };
  }
}

const r2 = (n: number) => Math.round(n * 100) / 100;
