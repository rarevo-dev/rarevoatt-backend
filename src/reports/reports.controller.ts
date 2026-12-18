import { lateSettled } from '../common/late.interceptor';
import { companyRules, forDay, overtimeOf, resolveRules } from '../attendance/rules';
import { BadRequestException, Controller, Get, Query, Res } from '@nestjs/common';
import { AttendanceService } from '../attendance/attendance.service';
import { Response } from 'express';
import * as ExcelJS from 'exceljs';
import PDFDocument = require('pdfkit');
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { rangeFor } from '../attendance/attendance.controller';
import { dateOnly, localParts } from '../common/time';

const fmtT = (d?: Date | null) => d ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(d) : '-';
const fmtH = (m: number) => `${Math.floor(m / 60)}h ${m % 60}m`;

@Kind('admin') @Controller('reports')
export class ReportsController {
  constructor(private prisma: PrismaService, private att: AttendanceService) {}

  @Get('overview')
  async overview(@User() u: Principal) {
    const scope = employeeScope(u);
    const today = dateOnly(localParts(new Date(), 'Asia/Kolkata').date);
    const total = await this.prisma.employee.count({ where: { active: true, ...scope } });
    const recs = await this.prisma.attendanceRecord.findMany({ where: { date: today, employee: scope } });
    const c = (f: (r: any) => boolean) => recs.filter(f).length;
    const present = c(r => !!r.checkIn);
    const onLeave = c(r => r.status === 'LEAVE');
    const wfh = c(r => r.wfh || r.status === 'WFH'), wfhNotIn = c(r => r.status === 'WFH' && !r.checkIn);

    // last 7 days and last 6 months
    const weekFrom = new Date(+today - 6 * 864e5);
    const week = await this.prisma.attendanceRecord.groupBy({ by: ['date', 'status'], where: { date: { gte: weekFrom, lte: today }, employee: scope }, _count: true });
    const monthFrom = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 5, 1));
    const monthRows = await this.prisma.attendanceRecord.findMany({ where: { date: { gte: monthFrom }, employee: scope }, select: { date: true, status: true, checkIn: true } });
    const monthly: Record<string, { present: number; absent: number; late: number }> = {};
    for (const r of monthRows) {
      const k = r.date.toISOString().slice(0, 7); monthly[k] ??= { present: 0, absent: 0, late: 0 };
      if (r.checkIn) monthly[k].present++; if (r.status === 'ABSENT') monthly[k].absent++; if (r.status === 'LATE') monthly[k].late++;
    }
    const recentEvents = await this.prisma.attendanceEvent.findMany({ where: { employee: scope }, orderBy: { at: 'desc' }, take: 20, include: { employee: { select: { name: true, employeeCode: true, photoUrl: true } } } });
    const exceptions = await this.prisma.attendanceEvent.findMany({ where: { employee: scope, verify: { in: ['OUTSIDE_RADIUS', 'FAILED', 'MANUAL'] }, at: { gte: weekFrom } }, orderBy: { at: 'desc' }, take: 10, include: { employee: { select: { name: true, employeeCode: true } } } });
    return {
      cards: { total, present, absent: Math.max(0, total - present - onLeave - wfhNotIn), late: c(r => r.lateMinutes > 0 && !lateSettled(r)), working: c(r => r.checkIn && !r.checkOut), onLeave, wfh, outNow: 0 },
      week, monthly, recentEvents, exceptions,
    };
  }

  /**
   * Records tab: a month ("YYYY-MM") or a year ("YYYY") for everyone or one employee. Totals per employee, and one row
   * per day with its parts (worked, client visit, additional, leave, missing). A year for everyone gives totals only.
   */
  @Get('records')
  async records(@User() u: Principal, @Query() q: { period?: string; employeeId?: string; departmentId?: string }) {
    const p = q.period || '', [y, m] = p.split('-').map(Number);
    if (!/^20\d{2}(-(0[1-9]|1[0-2]))?$/.test(p)) throw new BadRequestException('Choose the month or year');
    const from = new Date(Date.UTC(y, m ? m - 1 : 0, 1)), to = new Date(Date.UTC(y, m || 12, 0)), withDays = !!m || !!q.employeeId;
    const who = { ...employeeScope(u), id: q.employeeId || undefined, departmentId: q.departmentId || undefined };
    const [emps, visits, company] = await Promise.all([
      this.prisma.employee.findMany({ where: who, orderBy: { name: 'asc' }, include: { shift: true, office: { select: { timezone: true } }, records: { where: { date: { gte: from, lte: to } }, orderBy: { date: 'desc' }, include: { events: { where: withDays ? undefined : { id: '' }, select: { id: true, type: true, at: true, source: true, method: true, verify: true, confidence: true } } } } } }),
      this.prisma.clientVisit.findMany({ where: { date: { gte: from, lte: to }, status: 'APPROVED', employee: who } }),
      companyRules(this.prisma),
    ]);
    const rows: any[] = [];
    const employees = emps.filter(e => e.active || e.records.length).map(e => {
      const { rules } = resolveRules(e.shift, company, e.attendanceRules), mine = visits.filter(v => v.employeeId === e.id);
      const t = { id: e.id, name: e.name, employeeCode: e.employeeCode, records: e.records.length, worked: 0, late: 0, halfDay: 0, absent: 0, leave: 0, visits: mine.length, visitMinutes: 0, workMinutes: 0, lopMinutes: 0, extraMinutes: 0 };
      for (const r of e.records) {
        const need = forDay(rules, r.leaveHalf).minWorkMinutes, missing = r.checkIn && r.checkOut ? Math.max(0, need - r.workMinutes) : 0, extra = overtimeOf(r, rules);
        if (r.checkIn) t.worked++;
        if (r.status === 'LATE') t.late++; if (r.status === 'HALF_DAY') t.halfDay++;
        if (r.status === 'ABSENT') t.absent += r.leaveHalf ? 0.5 : 1;
        t.leave += r.status === 'LEAVE' ? 1 : r.leaveHalf ? 0.5 : 0;
        t.workMinutes += r.workMinutes; t.visitMinutes += r.visitMinutes; t.lopMinutes += missing; t.extraMinutes += extra.counted;
        if (withDays) rows.push({ id: r.id, date: r.date, employeeId: e.id, name: e.name, employeeCode: e.employeeCode, status: r.status, leaveHalf: r.leaveHalf, leaveDeduct: r.leaveDeduct, checkIn: r.checkIn, checkOut: r.checkOut, workMinutes: r.workMinutes, officeMinutes: Math.max(0, r.workMinutes - r.visitMinutes), visitMinutes: r.visitMinutes, lopMinutes: missing, extraMinutes: extra.counted, extraStatus: extra.status,
          parts: this.att.partsOf(r, mine.filter(v => +v.date === +r.date), e.shift, e.office?.timezone || 'Asia/Kolkata', rules.minWorkMinutes) });
      }
      return t;
    });
    rows.sort((a, b) => +b.date - +a.date || a.name.localeCompare(b.name));
    return { period: p, employees, rows };
  }

  @Get('export')
  async export(@User() u: Principal, @Query() q: any, @Res() res: Response) {
    const rows = await this.prisma.attendanceRecord.findMany({
      where: { date: rangeFor(q), status: q.status || undefined, officeId: q.officeId || undefined, employeeId: q.employeeId || undefined, employee: { ...employeeScope(u), departmentId: q.departmentId || undefined } },
      include: { employee: { include: { department: true, shift: true } }, office: true }, orderBy: [{ date: 'asc' }, { employee: { name: 'asc' } }],
    });
    const company = await companyRules(this.prisma);
    const extra = (r: (typeof rows)[number]) => { const o = overtimeOf(r, resolveRules(r.employee.shift, company, r.employee.attendanceRules).rules); return o.status === 'PENDING' ? `${fmtH(o.minutes)} (waiting)` : fmtH(o.counted); };
    const m = (n: number) => (n ? `${n}m` : '-');
    const data = rows.map(r => [r.date.toISOString().slice(0, 10), r.employee.employeeCode, r.employee.name, r.employee.department?.name || '-', r.office?.name || '-', r.status + (r.wfh && r.status !== 'WFH' ? ' (WFH)' : '') + (r.shortHours ? ' (short)' : ''), fmtT(r.checkIn), fmtT(r.checkOut), fmtH(r.workMinutes), m(r.breakMinutes), m(r.extraBreakMinutes), r.exitCount ? `${r.exitCount} (${r.exitMinutes}m)` : '-', extra(r), m(lateSettled(r) ? 0 : r.lateMinutes)]);
    const head = ['Date', 'Employee ID', 'Name', 'Department', 'Office', 'Status', 'Check-in', 'Check-out', 'Worked', 'Break', 'Extra break', 'Exits', 'Overtime', 'Late'];
    const name = `attendance-${new Date().toISOString().slice(0, 10)}`;
    if (q.format === 'pdf') {
      res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 30 }); doc.pipe(res);
      doc.fontSize(16).fillColor('#16845B').text('RarevoAtt Attendance Report').moveDown(0.5).fontSize(8).fillColor('#202923');
      const w = [52, 50, 90, 62, 62, 66, 44, 44, 44, 36, 40, 50, 44, 34];
      const line = (cols: string[], bold = false) => { let x = 30; const y = doc.y; doc.font(bold ? 'Helvetica-Bold' : 'Helvetica'); cols.forEach((c, i) => { doc.text(String(c), x, y, { width: w[i] - 4, lineBreak: false }); x += w[i]; }); doc.moveDown(0.6); if (doc.y > 560) doc.addPage(); };
      line(head, true); data.forEach(r => line(r as string[])); doc.end();
      return;
    }
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Attendance');
    ws.addRow(head).font = { bold: true }; data.forEach(r => ws.addRow(r)); ws.columns.forEach(c => (c.width = 16));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
    await wb.xlsx.write(res); res.end();
  }
}
