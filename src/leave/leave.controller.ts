import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { audit } from '../common/audit';
import { dateOnly } from '../common/time';
import { LeaveService, requestDates } from './leave.service';

const typeFields = (b: any) => ({
  name: b.name, daysYear: b.daysYear !== undefined ? Math.max(0, +b.daysYear || 0) : undefined,
  carryForward: b.carryForward !== undefined ? !!b.carryForward : undefined,
  monthlyLimit: b.monthlyLimit === undefined ? undefined : b.monthlyLimit === null || b.monthlyLimit === '' ? null : Math.max(0, +b.monthlyLimit),
  forAbsence: b.forAbsence !== undefined ? !!b.forAbsence : undefined,
});

/** Dates from the app: a list of days, or a from–to range (older app versions). */
function datesFrom(b: { dates?: string[]; fromDate?: string; toDate?: string }) {
  const ok = (d: any) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
  if (Array.isArray(b.dates) && b.dates.length) {
    if (!b.dates.every(ok)) throw new BadRequestException('Invalid date');
    if (b.dates.length > 60) throw new BadRequestException('Choose at most 60 days');
    return [...new Set(b.dates)].sort();
  }
  if (!ok(b.fromDate) || !ok(b.toDate) || b.fromDate! > b.toDate!) throw new BadRequestException('Choose the leave dates');
  return requestDates({ fromDate: dateOnly(b.fromDate!), toDate: dateOnly(b.toDate!) });
}

@Controller('leave')
export class LeaveController {
  constructor(private prisma: PrismaService, private notify: NotificationsService, private leave: LeaveService) {}

  @Get('types') types() { return this.prisma.leaveType.findMany({ orderBy: { name: 'asc' } }); }

  @Kind('admin') @Post('types')
  async addType(@User() u: Principal, @Body() b: any) {
    if (!b.name) throw new BadRequestException('Name is required');
    if (b.forAbsence) await this.prisma.leaveType.updateMany({ data: { forAbsence: false } });
    const t = await this.prisma.leaveType.create({ data: { ...typeFields(b), daysYear: Math.max(0, +b.daysYear || 12) } as any });
    await audit(this.prisma, u, 'leave.type_create', t.id, b);
    return t;
  }

  @Kind('admin') @Patch('types/:id')
  async updateType(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    if (b.forAbsence) await this.prisma.leaveType.updateMany({ where: { id: { not: id } }, data: { forAbsence: false } });
    const t = await this.prisma.leaveType.update({ where: { id }, data: typeFields(b) });
    await audit(this.prisma, u, 'leave.type_update', id, b);
    return t;
  }

  @Kind('admin') @Delete('types/:id')
  async deleteType(@User() u: Principal, @Param('id') id: string) {
    if (await this.prisma.leaveRequest.count({ where: { leaveTypeId: id } })) throw new BadRequestException('This leave type has requests. Set its days to 0 instead.');
    await this.prisma.leaveType.delete({ where: { id } });
    await audit(this.prisma, u, 'leave.type_delete', id);
    return { ok: true };
  }

  /** Employee: yearly leave, used, remaining this month, loss of pay. */
  @Kind('employee') @Get('summary')
  mySummary(@User() u: Principal, @Query('year') year?: string) { return this.leave.summary(u.id, +(year || new Date().getUTCFullYear())); }

  @Kind('admin') @Get('summary/:employeeId')
  async summary(@User() u: Principal, @Param('employeeId') id: string, @Query('year') year?: string) {
    if (!(await this.prisma.employee.findFirst({ where: { id, ...employeeScope(u) } }))) throw new NotFoundException();
    return this.leave.summary(id, +(year || new Date().getUTCFullYear()));
  }

  /** Employee: before sending, how many of these days are paid and how many loss of pay. */
  @Kind('employee') @Post('preview')
  async preview(@User() u: Principal, @Body() b: { leaveTypeId: string; dates?: string[]; fromDate?: string; toDate?: string }) {
    const { days, paid, lop } = await this.leave.split(u.id, b.leaveTypeId, datesFrom(b));
    return { days: days.length, paid: paid.length, lop: lop.length, paidDates: paid, lopDates: lop, skipped: datesFrom(b).length - days.length };
  }

  @Get('requests')
  list(@User() u: Principal, @Query() q: { status?: string; employeeId?: string }) {
    const where: any = u.kind === 'employee' ? { employeeId: u.id } : { employee: employeeScope(u), employeeId: q.employeeId || undefined };
    if (q.status) where.status = q.status;
    return this.prisma.leaveRequest.findMany({ where, include: { leaveType: true, employee: { select: { name: true, employeeCode: true } } }, orderBy: { createdAt: 'desc' } });
  }

  @Kind('employee') @Post('requests')
  async request(@User() u: Principal, @Body() b: { leaveTypeId: string; dates?: string[]; fromDate?: string; toDate?: string; reason?: string; acceptLop?: boolean }) {
    const all = datesFrom(b);
    const { days, paid, lop } = await this.leave.split(u.id, b.leaveTypeId, all);
    if (!days.length) throw new BadRequestException('The chosen days are holidays or weekly offs');
    const overlap = await this.prisma.leaveRequest.findFirst({ where: { employeeId: u.id, status: { in: ['PENDING', 'APPROVED'] }, OR: [{ dates: { hasSome: days.map(dateOnly) } }, { dates: { isEmpty: true }, fromDate: { lte: dateOnly(days[days.length - 1]) }, toDate: { gte: dateOnly(days[0]) } }] } });
    if (overlap) throw new BadRequestException('You already have a leave request on one of these days');
    if (lop.length && !b.acceptLop && b.dates) throw new BadRequestException(`${lop.length} of these days would be loss of pay. Confirm to send.`);
    const r = await this.prisma.leaveRequest.create({
      data: { employeeId: u.id, leaveTypeId: b.leaveTypeId, dates: days.map(dateOnly), fromDate: dateOnly(days[0]), toDate: dateOnly(days[days.length - 1]), reason: b.reason?.slice(0, 1000), paidDays: paid.length, lopDays: lop.length, lopDates: lop.map(dateOnly) },
      include: { employee: true, leaveType: true },
    });
    await this.notify.toAdmins('leave_request', 'New leave request', `${r.employee.name} (${r.employee.employeeCode}) requested ${r.leaveType.name} for ${days.length} day(s): ${days.join(', ')}${lop.length ? ` (${lop.length} loss of pay)` : ''}.`);
    return r;
  }

  /** Employee can cancel a request that is still waiting. */
  @Kind('employee') @Delete('requests/:id')
  async cancel(@User() u: Principal, @Param('id') id: string) {
    const r = await this.prisma.leaveRequest.findFirst({ where: { id, employeeId: u.id } });
    if (!r) throw new NotFoundException();
    if (r.status !== 'PENDING') throw new BadRequestException('Only waiting requests can be cancelled');
    await this.prisma.leaveRequest.delete({ where: { id } });
    return { ok: true };
  }

  /** Approve: the paid / loss-of-pay split is worked out again with today's balance; absent days on those dates become leave. */
  @Kind('admin') @Patch('requests/:id')
  async decide(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const cur = await this.prisma.leaveRequest.findUnique({ where: { id }, include: { employee: true } });
    if (!cur || !(await this.prisma.employee.findFirst({ where: { id: cur.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    let data: any = { status: b.status, decidedBy: u.id, decidedAt: new Date() };
    let paid: string[] = [], lop: string[] = [];
    if (b.status === 'APPROVED') {
      ({ paid, lop } = await this.leave.split(cur.employeeId, cur.leaveTypeId, requestDates(cur), id));
      data = { ...data, paidDays: paid.length, lopDays: lop.length, lopDates: lop.map(dateOnly) };
    }
    const r = await this.prisma.leaveRequest.update({ where: { id }, data });
    if (b.status === 'APPROVED') {
      for (const d of [...paid, ...lop]) {
        await this.prisma.attendanceRecord.updateMany({ where: { employeeId: r.employeeId, date: dateOnly(d), checkIn: null, status: { in: ['ABSENT', 'LEAVE'] } }, data: { status: 'LEAVE', leaveDeduct: lop.includes(d) ? 'LOP' : null } });
      }
    }
    const days = paid.length + lop.length;
    await this.notify.toEmployee(r.employeeId, b.status === 'APPROVED' ? 'leave_approved' : 'leave_rejected', `Leave ${b.status.toLowerCase()}`,
      b.status === 'APPROVED' ? `Your leave for ${days} day(s) was approved${lop.length ? `: ${paid.length} paid, ${lop.length} loss of pay` : ''}.${b.note ? ` Note: ${b.note}` : ''}` : `Your leave request was rejected.${b.note ? ` Note: ${b.note}` : ''}`);
    await audit(this.prisma, u, 'leave.decide', id, b);
    return r;
  }

  @Get('holidays') holidays(@Query('year') year?: string) {
    const y = +(year || new Date().getFullYear());
    return this.prisma.holiday.findMany({ where: { date: { gte: new Date(Date.UTC(y, 0, 1)), lte: new Date(Date.UTC(y, 11, 31)) } }, orderBy: { date: 'asc' } });
  }
  @Kind('admin') @Post('holidays') addHoliday(@Body() b: { name: string; date: string }) { return this.prisma.holiday.create({ data: { name: b.name, date: dateOnly(b.date) } }); }
  @Kind('admin') @Delete('holidays/:id') delHoliday(@Param('id') id: string) { return this.prisma.holiday.delete({ where: { id } }); }
}
