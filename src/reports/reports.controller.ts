import { sessionsOf, visitsOfDay } from '../attendance/detection';
import { lateSettled } from '../common/late.interceptor';
import { afterShiftOf, companyRules, leavePart, overtimeOf, resolveRules, leaveTime } from '../attendance/rules';
import { BadRequestException, Controller, Get, NotFoundException, Param, Query, Res } from '@nestjs/common';
import { AttendanceService } from '../attendance/attendance.service';
import { MonthService } from '../attendance/month.service';
import { ledgerDay } from '../attendance/ledger';
import { Response } from 'express';
import * as ExcelJS from 'exceljs';
import PDFDocument = require('pdfkit');
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { rangeFor } from '../attendance/attendance.controller';
import { dateOnly, localParts, shiftTimes, zonedTime } from '../common/time';

const fmtT = (d?: Date | null) => d ? new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(d) : '-';
/** Records tab filters: with a client visit, a visit that ran over into loss of pay, waiting for an answer, loss of pay, part-day leave. */
export const inFilter = (r: any, f: string) => (f === 'VISIT' ? r.visits.length > 0 : f === 'OVER' ? r.overMinutes > 0 : f === 'ASKED' ? r.visits.some((v: any) => v.extraStatus === 'PENDING') : f === 'LOP' ? r.lopMinutes > 0 || r.leaveDeduct === 'LOP' : f === 'HALF_LEAVE' ? !!r.leaveHalf : false);
const fmtH = (m: number) => `${Math.floor(m / 60)}h ${m % 60}m`;

@Kind('admin') @Controller('reports')
export class ReportsController {
  constructor(private prisma: PrismaService, private att: AttendanceService, private months: MonthService) {}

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
      this.prisma.employee.findMany({ where: who, orderBy: { name: 'asc' }, include: { shift: true, office: { select: { timezone: true } }, records: { where: { date: { gte: from, lte: to } }, orderBy: { date: 'desc' }, include: { events: { where: withDays ? undefined : { id: '' }, select: { id: true, type: true, at: true, source: true, method: true, verify: true, confidence: true } }, adjustments: { select: { fromAt: true, toAt: true } } } } } }),
      this.prisma.clientVisit.findMany({ where: { date: { gte: from, lte: to }, status: 'APPROVED', employee: who } }),
      companyRules(this.prisma),
    ]);
    const today = localParts(new Date(), 'Asia/Kolkata').date, lopFromShortage = (await this.prisma.setting.findUnique({ where: { key: 'lopFromShortage' } }))?.value !== false;
    const live = await this.att.liveDays(emps.flatMap(e => e.records)); // still running today: hours up to now
    const where = new Map(await Promise.all(emps.flatMap(e => (withDays ? e.records : []).filter(r => live.has(r.id)).map(async r => [r.id, await this.att.whereNow(r, e.shift, e.office?.timezone || 'Asia/Kolkata')] as const))));
    const rows: any[] = [];
    const employees = emps.filter(e => e.active || e.records.length).map(e => {
      const { rules } = resolveRules(e.shift, company, e.attendanceRules), mine = visits.filter(v => v.employeeId === e.id);
      const t = { id: e.id, name: e.name, employeeCode: e.employeeCode, records: e.records.length, worked: 0, late: 0, halfDay: 0, absent: 0, leave: 0, visits: mine.length, visitApproved: mine.reduce((n, v) => n + Math.round((+v.toAt - +v.fromAt) / 60e3), 0), visitMinutes: 0, workMinutes: 0, lopMinutes: 0, extraMinutes: 0, extraPending: 0, afterShift: withDays ? 0 : null as number | null };
      for (const r0 of e.records) {
        const run = live.get(r0.id), r = run ? { ...r0, ...run } : r0;
        const x = ledgerDay({ date: r.date.toISOString().slice(0, 10), today, startedOn: '', kind: 'WORKDAY', leaveHalf: r.leaveHalf, leaveWeight: r.leaveWeight, rec: r, rules, lopFromShortage }), missing = r.checkIn ? x.lop : 0, extra = { counted: x.extra, status: x.approval };
        if (r.checkIn || r.workMinutes > 0) t.worked++; // also a day marked as worked by the admin
        if (r.status === 'LATE') t.late++; if (r.status === 'HALF_DAY') t.halfDay++;
        if (r.status === 'ABSENT') t.absent += 1 - leavePart(r);
        t.leave += r.leaveUsed ?? (r.status === 'LEAVE' ? 1 : leavePart(r));
        t.workMinutes += r.workMinutes; t.visitMinutes += r.visitMinutes; t.lopMinutes += missing; t.extraMinutes += extra.counted; t.extraPending += x.extraPending;
        const went = mine.filter(v => +v.date === +r.date), tz = e.office?.timezone || 'Asia/Kolkata';
        const after = run && withDays ? run.afterShift : withDays ? afterShiftOf(r, r.events, went, r.adjustments, rules, zonedTime(r.date.toISOString().slice(0, 10), shiftTimes(e.shift).end, tz)) : 0;
        if (t.afterShift != null) t.afterShift += after;
        const end = r.needMinutes === 0 ? null : zonedTime(r.date.toISOString().slice(0, 10), shiftTimes(e.shift).end, tz), grace = e.shift?.exitDelayMinutes ?? 15;
        const dayVisits = withDays && went.length ? visitsOfDay(sessionsOf(r, r.events, end, grace, new Date(), went), went, end, grace, missing) : [];
        if (withDays) rows.push({ visits: dayVisits, overMinutes: dayVisits.reduce((t, v) => t + v.over, 0), afterShift: after, id: r.id, date: r.date, employeeId: e.id, name: e.name, employeeCode: e.employeeCode, status: r.status, leaveHalf: r.leaveHalf, leaveFrom: r.leaveFrom, leaveTo: r.leaveTo, time: r.leaveHalf ? leaveTime({ half: r.leaveHalf, leaveFrom: r.leaveFrom, leaveTo: r.leaveTo }, e.shift) : null, leaveUsed: r.leaveUsed, leaveWeight: r.leaveWeight, leaveDeduct: r.leaveDeduct, checkIn: r.checkIn, checkOut: r.checkOut, workMinutes: r.workMinutes, officeMinutes: Math.max(0, r.workMinutes - r.visitMinutes), visitMinutes: r.visitMinutes, lopMinutes: missing, extraMinutes: extra.counted, extraPending: x.extraPending, extraStatus: extra.status, live: !!run, now: where.get(r.id) ?? null,
          parts: this.att.partsOf(r, went, e.shift, tz, rules.minWorkMinutes) });
      }
      return t;
    });
    rows.sort((a, b) => +b.date - +a.date || a.name.localeCompare(b.name));
    return { period: p, employees, rows };
  }

  private static month(v: any): string {
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(v || '')) throw new BadRequestException('Choose the month');
    return v;
  }
  private static who(u: Principal, q: any) {
    return { AND: [employeeScope(u), { officeId: q.officeId || undefined, departmentId: q.departmentId || undefined, shiftId: q.shiftId || undefined, id: q.employeeId || undefined }] };
  }

  /** Monthly report: one line per employee. The numbers are the sums of the days in month/:employeeId. */
  @Get('month')
  async month(@User() u: Principal, @Query() q: any) {
    return (await this.months.report(ReportsController.who(u, q), ReportsController.month(q.month))).map(({ days, ...e }) => e);
  }

  @Get('month/export')
  async monthExport(@User() u: Principal, @Query() q: any, @Res() res: Response) {
    const month = ReportsController.month(q.month), list = await this.months.report(ReportsController.who(u, q), month);
    const h = (n: number) => (n ? `${n < 0 ? '-' : ''}${fmtH(Math.abs(n))}` : '0h');
    const head = ['Employee', 'Employee ID', 'Present', 'Half days', 'Absent', 'Late days', 'Scheduled', 'Worked', 'In shift', 'After shift', 'Remaining', 'Extra', 'Extra waiting', 'Final balance', 'Loss of pay', 'Leave taken', 'Leave left (month)', 'Leave left (year)', 'Days to settle'];
    const data = list.map(e => { const t = e.totals; return [e.name, e.employeeCode, t.present, t.halfDays, t.absent, t.lateDays, h(t.scheduled), h(t.worked), h(t.inShift), h(t.afterShift), h(t.remaining), h(t.extra), h(t.extraPending), h(t.balance), h(t.lop), e.leave.taken, e.leave.leftMonth, e.leave.leftYear, t.incomplete]; });
    const S = (k: keyof (typeof list)[number]['totals']) => list.reduce((t, e) => t + e.totals[k], 0), L = (k: 'taken' | 'leftMonth' | 'leftYear') => Math.round(list.reduce((t, e) => t + e.leave[k], 0) * 100) / 100;
    if (list.length) data.push([`Total (${list.length})`, '', S('present'), S('halfDays'), S('absent'), S('lateDays'), h(S('scheduled')), h(S('worked')), h(S('inShift')), h(S('afterShift')), h(S('remaining')), h(S('extra')), h(S('extraPending')), h(S('balance')), h(S('lop')), L('taken'), L('leftMonth'), L('leftYear'), S('incomplete')]);
    // Same colours as on the screen: loss of pay and minus red, extra and plus green, zero neutral.
    const color = (c: number, v: any) => (v === '0h' ? null : c === 14 || (c === 13 && String(v).startsWith('-')) ? 'DC5555' : c === 11 || c === 13 ? '16845B' : null);
    const name = `monthly-report-${month}`;
    if (q.format === 'pdf') {
      res.setHeader('Content-Type', 'application/pdf'); res.setHeader('Content-Disposition', `attachment; filename="${name}.pdf"`);
      const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 24 }); doc.pipe(res);
      doc.fontSize(15).fillColor('#16845B').text(`RarevoAtt monthly report ${month}`).moveDown(0.5).fontSize(7);
      const w = [76, 42, 34, 34, 34, 34, 44, 44, 44, 44, 44, 42, 42, 46, 46, 38, 38, 38, 30];
      const line = (cols: any[], bold = false) => {
        let x = 24; const y = doc.y;
        cols.forEach((c, i) => { const col = bold ? null : color(i, c); doc.font(bold || col ? 'Helvetica-Bold' : 'Helvetica').fillColor(col ? `#${col}` : '#202923').text(String(c), x, y, { width: w[i] - 4, height: 18 }); x += w[i]; });
        doc.y = y + (bold ? 20 : 13); if (doc.y > 550) doc.addPage();
      };
      line(head, true); data.forEach(r => line(r)); doc.end();
      return;
    }
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet('Monthly report'), ds = wb.addWorksheet('Day by day');
    ws.addRow(head).font = { bold: true };
    for (const r of data) ws.addRow(r).eachCell((cell, c) => { const col = color(c - 1, cell.value); if (col) cell.font = { bold: true, color: { argb: `FF${col}` } }; });
    if (list.length) ws.lastRow!.eachCell(cell => { cell.font = { ...cell.font, bold: true }; cell.border = { top: { style: 'medium' } }; });
    ds.addRow(['Date', 'Employee', 'Employee ID', 'Status', 'Check-in', 'Check-out', 'Late', 'Required', 'Worked', 'In shift', 'After shift', 'Remaining', 'Extra', 'Balance', 'Loss of pay', 'Settled']).font = { bold: true };
    for (const e of list) for (const d of e.days) if (d.status || d.state !== 'NONE') ds.addRow([d.date, e.name, e.employeeCode, d.status, fmtT(d.checkIn), fmtT(d.checkOut), h(d.late), h(d.scheduled), h(d.worked), h(d.inShift), h(d.afterShift), h(d.remaining), h(d.extra), h(d.balance), h(d.lop), d.state === 'DONE' ? 'Yes' : 'No']);
    for (const s of [ws, ds]) { s.columns.forEach(c => (c.width = 15)); s.views = [{ state: 'frozen', ySplit: 1 }]; }
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'); res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
    await wb.xlsx.write(res); res.end();
  }

  /** One employee's week, month or year in hours, for their profile. */
  @Get('period/:employeeId')
  async period(@User() u: Principal, @Param('employeeId') id: string, @Query('period') period: string, @Query('date') date?: string) {
    const r = await this.months.period({ AND: [employeeScope(u), { id }] }, period, date);
    if (!r) throw new NotFoundException();
    return r;
  }

  /** One employee's month, day by day, with the history of corrections. */
  @Get('month/:employeeId')
  async monthDays(@User() u: Principal, @Param('employeeId') id: string, @Query('month') m: string) {
    const month = ReportsController.month(m), [e] = await this.months.report({ AND: [employeeScope(u), { id }] }, month);
    if (!e) throw new NotFoundException();
    const logs = await this.prisma.auditLog.findMany({ where: { target: id, action: { startsWith: 'attendance.' }, createdAt: { gte: dateOnly(`${month}-01`) } }, include: { admin: { select: { name: true } } }, orderBy: { createdAt: 'desc' } });
    const history = (date: string) => logs.filter(l => { const x = l.meta as any; return x?.date === date || (Array.isArray(x?.dates) && x.dates.includes(date)); })
      .map(l => { const x = l.meta as any; return { at: l.createdAt, by: l.admin?.name || 'System', action: l.action.slice('attendance.'.length), reason: x?.note ?? null, before: x?.before?.[date] ?? null, after: x?.after?.[date] ?? null }; });
    return { ...e, month, days: e.days.map(d => ({ ...d, history: history(d.date) })) };
  }

  @Get('export')
  async export(@User() u: Principal, @Query() q: any, @Res() res: Response) {
    // Filters of the Records tab that are not a status: the same days as shown there.
    const only = q.filter ? (await this.records(u, q)).rows.filter(r => inFilter(r, q.filter)).map(r => r.id as string) : null;
    const rows = await this.prisma.attendanceRecord.findMany({
      where: { id: only ? { in: only } : undefined, date: rangeFor(q), status: q.status || undefined, officeId: q.officeId || undefined, employeeId: q.employeeId || undefined, employee: { ...employeeScope(u), departmentId: q.departmentId || undefined } },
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
