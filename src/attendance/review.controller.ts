import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { audit } from '../common/audit';
import { NotificationsService } from '../notifications/notifications.service';
import { companyRules, overtimeOf, resolveRules } from './rules';

/** What an admin has to look at: uncertain attendance, and time beyond the full day waiting for approval. */
@Kind('admin') @Controller('attendance')
export class ReviewController {
  constructor(private prisma: PrismaService, private notify: NotificationsService) {}

  /** Finished days of the last `days` (default 62) whose time beyond the full day needs a decision, or had one. */
  private async overtimeRows(u: Principal, ids?: string[]) {
    const [rows, company] = await Promise.all([
      this.prisma.attendanceRecord.findMany({ where: { ...(ids ? { id: { in: ids } } : { date: { gte: new Date(Date.now() - 62 * 864e5) } }), checkOut: { not: null }, employee: employeeScope(u) }, include: { employee: { select: { id: true, name: true, employeeCode: true, shift: true, attendanceRules: true } } }, orderBy: { date: 'desc' } }),
      companyRules(this.prisma),
    ]);
    return rows.map(r => ({ r, o: overtimeOf(r, resolveRules(r.employee.shift, company, r.employee.attendanceRules).rules) })).filter(x => x.o.status);
  }

  @Get('review')
  async review(@User() u: Principal, @Query('status') status = 'OPEN') {
    const [exceptions, ot] = await Promise.all([
      this.prisma.attendanceException.findMany({ where: { status: status === 'OPEN' ? 'OPEN' : undefined, employee: employeeScope(u) }, include: { employee: { select: { id: true, name: true, employeeCode: true } } }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 300 }),
      this.overtimeRows(u),
    ]);
    const overtime = ot.filter(x => status !== 'OPEN' || x.o.status === 'PENDING').map(({ r, o }) => ({ id: r.id, date: r.date, employee: { id: r.employee.id, name: r.employee.name, employeeCode: r.employee.employeeCode }, checkIn: r.checkIn, checkOut: r.checkOut, workMinutes: r.workMinutes, minutes: o.minutes, status: o.status, note: r.overtimeNote }));
    return { exceptions, overtime };
  }

  @Post('review/:id/resolve')
  async resolve(@User() u: Principal, @Param('id') id: string, @Body() b: { note?: string }) {
    const x = await this.prisma.attendanceException.findFirst({ where: { id, employee: employeeScope(u) } });
    if (!x) throw new NotFoundException();
    const r = await this.prisma.attendanceException.update({ where: { id }, data: { status: 'RESOLVED', resolvedBy: u.id, resolvedAt: new Date(), note: typeof b?.note === 'string' ? b.note.trim().slice(0, 300) || null : null } });
    await audit(this.prisma, u, 'attendance.review', x.employeeId, { id, kind: x.kind, date: x.date, note: r.note });
    return r;
  }

  /** Approve or reject time beyond the full day for one or many days. Hours that fill the full day are not affected. */
  @Post('overtime')
  async overtime(@User() u: Principal, @Body() b: { ids: string[]; status: 'APPROVED' | 'REJECTED'; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    if (!Array.isArray(b.ids) || !b.ids.length || b.ids.length > 500 || !b.ids.every(x => typeof x === 'string')) throw new BadRequestException('Choose the days');
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 300) || null : null;
    const rows = await this.overtimeRows(u, b.ids);
    for (const { r, o } of rows) {
      await this.prisma.attendanceRecord.update({ where: { id: r.id }, data: { overtimeStatus: b.status, overtimeDecidedMin: o.minutes, overtimeNote: note, overtimeBy: u.id } });
      await this.notify.toEmployee(r.employeeId, 'overtime_decided', `Extra hours ${b.status.toLowerCase()}`, `${Math.floor(o.minutes / 60)}h ${o.minutes % 60}m on ${r.date.toISOString().slice(0, 10)}.${note ? ` Note: ${note}` : ''}`);
    }
    await audit(this.prisma, u, 'attendance.overtime', undefined, { status: b.status, note, days: rows.map(({ r, o }) => ({ id: r.id, date: r.date, employeeCode: r.employee.employeeCode, minutes: o.minutes })) });
    return { updated: rows.length };
  }
}
