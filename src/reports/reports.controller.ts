import { lateSettled } from '../common/late.interceptor';
import { companyRules, overtimeOf, resolveRules } from '../attendance/rules';
import { Controller, Get, Query, Res } from '@nestjs/common';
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
  constructor(private prisma: PrismaService) {}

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
