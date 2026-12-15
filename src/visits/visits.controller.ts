import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { AttendanceService } from '../attendance/attendance.service';
import { audit } from '../common/audit';
import { dateOnly, hm, zonedTime } from '../common/time';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Client visits: the employee asks for hours away from the office during the shift; the admin approves. Approved time counts as work. */
@Controller()
export class VisitsController {
  constructor(private prisma: PrismaService, private notify: NotificationsService, private att: AttendanceService) {}

  @Kind('employee') @Get('me/visits')
  mine(@User() u: Principal) { return this.prisma.clientVisit.findMany({ where: { employeeId: u.id }, orderBy: { fromAt: 'desc' }, take: 60 }); }

  @Kind('employee') @Post('me/visits')
  async request(@User() u: Principal, @Body() b: { date: string; from: string; to: string; client: string; purpose?: string }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b?.date || '') || !HHMM.test(b.from || '') || !HHMM.test(b.to || '')) throw new BadRequestException('Choose the date and hours');
    if (hm(b.to) <= hm(b.from)) throw new BadRequestException('End time must be after start time');
    if (!b.client?.trim()) throw new BadRequestException('Enter the client name');
    const e = await this.prisma.employee.findUniqueOrThrow({ where: { id: u.id }, include: { office: true } });
    const tz = e.office?.timezone || 'Asia/Kolkata';
    const fromAt = zonedTime(b.date, hm(b.from), tz), toAt = zonedTime(b.date, hm(b.to), tz);
    const clash = await this.prisma.clientVisit.findFirst({ where: { employeeId: u.id, status: { in: ['PENDING', 'APPROVED'] }, fromAt: { lt: toAt }, toAt: { gt: fromAt } } });
    if (clash) throw new BadRequestException('You already have a visit in these hours');
    const v = await this.prisma.clientVisit.create({ data: { employeeId: u.id, date: dateOnly(b.date), fromAt, toAt, client: b.client.trim().slice(0, 200), purpose: b.purpose?.trim().slice(0, 1000) } });
    await this.notify.toAdmins('visit_request', 'Client visit request', `${e.name} (${e.employeeCode}) asked for a client visit to ${v.client} on ${b.date}, ${b.from}–${b.to}.`);
    return v;
  }

  @Kind('employee') @Delete('me/visits/:id')
  async cancel(@User() u: Principal, @Param('id') id: string) {
    const v = await this.prisma.clientVisit.findFirst({ where: { id, employeeId: u.id } });
    if (!v) throw new NotFoundException();
    if (v.status !== 'PENDING') throw new BadRequestException('Only waiting requests can be cancelled');
    await this.prisma.clientVisit.delete({ where: { id } });
    return { ok: true };
  }

  @Kind('admin') @Get('visits')
  list(@User() u: Principal, @Query('status') status?: string, @Query('employeeId') employeeId?: string) {
    return this.prisma.clientVisit.findMany({ where: { status: status || undefined, employeeId: employeeId || undefined, employee: employeeScope(u) }, include: { employee: { select: { id: true, name: true, employeeCode: true } } }, orderBy: { fromAt: 'desc' }, take: 300 });
  }

  /** Approve / reject. A finished day is recalculated so the visit hours move from break to work. */
  @Kind('admin') @Patch('visits/:id')
  async decide(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const v = await this.prisma.clientVisit.findUnique({ where: { id } });
    if (!v || !(await this.prisma.employee.findFirst({ where: { id: v.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { status: b.status, adminNote: b.note?.slice(0, 500), decidedBy: u.id, decidedAt: new Date() } });
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: v.employeeId, date: v.date } } });
    if (rec?.checkIn && rec.checkOut) await this.att.finalize(rec.id, rec.checkOut);
    await this.notify.toEmployee(v.employeeId, b.status === 'APPROVED' ? 'visit_approved' : 'visit_rejected', `Client visit ${b.status.toLowerCase()}`,
      `${v.client}: ${b.status === 'APPROVED' ? 'the hours count as work' : 'time away counts as a break'}.${b.note ? ` Note: ${b.note}` : ''}`);
    await audit(this.prisma, u, 'visit.decide', id, b);
    return upd;
  }
}
