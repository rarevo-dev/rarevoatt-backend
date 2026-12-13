import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { audit } from '../common/audit';
import { dateOnly } from '../common/time';

@Controller('leave')
export class LeaveController {
  constructor(private prisma: PrismaService, private notify: NotificationsService) {}

  @Get('types') types() { return this.prisma.leaveType.findMany({ orderBy: { name: 'asc' } }); }
  @Kind('admin') @Post('types') addType(@Body() b: { name: string; daysYear: number }) { return this.prisma.leaveType.create({ data: { name: b.name, daysYear: +b.daysYear || 12 } }); }

  @Get('requests')
  list(@User() u: Principal, @Query() q: { status?: string; employeeId?: string }) {
    const where: any = u.kind === 'employee' ? { employeeId: u.id } : { employee: employeeScope(u), employeeId: q.employeeId || undefined };
    if (q.status) where.status = q.status;
    return this.prisma.leaveRequest.findMany({ where, include: { leaveType: true, employee: { select: { name: true, employeeCode: true } } }, orderBy: { createdAt: 'desc' } });
  }

  @Kind('employee') @Post('requests')
  async request(@User() u: Principal, @Body() b: { leaveTypeId: string; fromDate: string; toDate: string; reason?: string }) {
    const r = await this.prisma.leaveRequest.create({ data: { employeeId: u.id, leaveTypeId: b.leaveTypeId, fromDate: dateOnly(b.fromDate), toDate: dateOnly(b.toDate), reason: b.reason }, include: { employee: true } });
    await this.notify.toAdmins('leave_request', 'New leave request', `${r.employee.name} requested leave ${b.fromDate} to ${b.toDate}.`);
    return r;
  }

  @Kind('admin') @Patch('requests/:id')
  async decide(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED' }) {
    const r = await this.prisma.leaveRequest.update({ where: { id }, data: { status: b.status, decidedBy: u.id, decidedAt: new Date() } });
    await this.notify.toEmployee(r.employeeId, b.status === 'APPROVED' ? 'leave_approved' : 'leave_rejected', `Leave ${b.status.toLowerCase()}`, `Your leave request was ${b.status.toLowerCase()}.`);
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
