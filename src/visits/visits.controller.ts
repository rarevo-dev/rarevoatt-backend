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

  /** The visit took longer than approved: ask the admin for a later end time (from the visit history, also days later). */
  @Kind('employee') @Post('me/visits/:id/extra')
  async requestExtra(@User() u: Principal, @Param('id') id: string, @Body() b: { to: string; reason?: string }) {
    const v = await this.prisma.clientVisit.findFirst({ where: { id, employeeId: u.id }, include: { employee: { include: { office: true } } } });
    if (!v) throw new NotFoundException();
    if (v.status !== 'APPROVED') throw new BadRequestException('Extra time can be added to an approved visit only');
    if (v.extraStatus === 'PENDING') throw new BadRequestException('Your extra time request is already waiting for your admin');
    if (+v.fromAt > Date.now()) throw new BadRequestException('This visit has not started yet');
    if (!HHMM.test(b?.to || '')) throw new BadRequestException('Choose the time the visit really ended');
    const tz = v.employee.office?.timezone || 'Asia/Kolkata', day = v.date.toISOString().slice(0, 10);
    const extraTo = zonedTime(day, hm(b.to), tz);
    if (+extraTo <= +v.toAt) throw new BadRequestException('The new end time must be after the approved end time');
    const clash = await this.prisma.clientVisit.findFirst({ where: { id: { not: id }, employeeId: u.id, status: { in: ['PENDING', 'APPROVED'] }, fromAt: { lt: extraTo }, toAt: { gt: v.toAt } } });
    if (clash) throw new BadRequestException('You already have another visit in these hours');
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { extraTo, extraStatus: 'PENDING', extraReason: typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) || null : null, extraNote: null } });
    const time = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d);
    await this.notify.toAdmins('visit_extra_request', 'Extra client visit time', `${v.employee.name} (${v.employee.employeeCode}) asked for extra time at ${v.client} on ${day}: ${time(v.toAt)} to ${time(extraTo)}.`);
    return upd;
  }

  @Kind('employee') @Delete('me/visits/:id/extra')
  async cancelExtra(@User() u: Principal, @Param('id') id: string) {
    const r = await this.prisma.clientVisit.updateMany({ where: { id, employeeId: u.id, extraStatus: 'PENDING' }, data: { extraTo: null, extraStatus: null, extraReason: null } });
    if (!r.count) throw new BadRequestException('Only waiting requests can be cancelled');
    return { ok: true };
  }

  @Kind('admin') @Get('visits')
  list(@User() u: Principal, @Query('status') status?: string, @Query('employeeId') employeeId?: string, @Query('month') month?: string, @Query('year') year?: string) {
    const [y, m] = /^\d{4}-(0[1-9]|1[0-2])$/.test(month || '') ? month!.split('-').map(Number) : []; // one month or year: all of its visits
    const yr = /^20\d{2}$/.test(year || '') ? +year! : 0;
    const range = y ? { gte: new Date(Date.UTC(y, m - 1, 1)), lte: new Date(Date.UTC(y, m, 0)) } : yr ? { gte: new Date(Date.UTC(yr, 0, 1)), lte: new Date(Date.UTC(yr, 11, 31)) } : null;
    return this.prisma.clientVisit.findMany({ where: { ...(status === 'PENDING' ? { OR: [{ status }, { extraStatus: status }] } : { status: status || undefined }), employeeId: employeeId || undefined, ...(range ? { date: range } : {}), employee: employeeScope(u) }, include: { employee: { select: { id: true, name: true, employeeCode: true } } }, orderBy: { fromAt: 'desc' }, take: range ? undefined : 300 });
  }

  /** Approve / reject. A finished day is recalculated so the visit hours move from break to work. */
  @Kind('admin') @Patch('visits/:id')
  async decide(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const v = await this.prisma.clientVisit.findUnique({ where: { id } });
    if (!v || !(await this.prisma.employee.findFirst({ where: { id: v.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { status: b.status, adminNote: b.note?.slice(0, 500), decidedBy: u.id, decidedAt: new Date() } });
    await this.att.applyVisit(upd);
    await this.notify.toEmployee(v.employeeId, b.status === 'APPROVED' ? 'visit_approved' : 'visit_rejected', `Client visit ${b.status.toLowerCase()}`,
      `${v.client}: ${b.status === 'APPROVED' ? 'the hours count as work' : 'time away counts as a break'}.${b.note ? ` Note: ${b.note}` : ''}`);
    await audit(this.prisma, u, 'visit.decide', id, b);
    return upd;
  }

  /** Accept / reject extra visit time. Accepted: the visit ends later and the day is counted again with those hours. */
  @Kind('admin') @Patch('visits/:id/extra')
  async decideExtra(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const v = await this.prisma.clientVisit.findUnique({ where: { id } });
    if (!v || !(await this.prisma.employee.findFirst({ where: { id: v.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    if (v.status !== 'APPROVED' || v.extraStatus !== 'PENDING' || !v.extraTo) throw new BadRequestException('This request was already decided');
    const ok = b.status === 'APPROVED';
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { extraStatus: b.status, extraNote: typeof b.note === 'string' ? b.note.slice(0, 500) || null : null, ...(ok ? { toAt: v.extraTo, plannedTo: v.plannedTo ?? v.toAt } : {}) } });
    if (ok) await this.att.applyVisit(upd);
    const mins = Math.round((+v.extraTo - +v.toAt) / 60000), long = `${Math.floor(mins / 60)}h ${mins % 60}m`;
    await this.notify.toEmployee(v.employeeId, ok ? 'visit_approved' : 'visit_rejected', `Extra visit time ${ok ? 'accepted' : 'rejected'}`,
      `${v.client}: ${ok ? `${long} more counts as work` : `the extra ${long} does not count as work`}.${b.note ? ` Note: ${b.note}` : ''}`);
    await audit(this.prisma, u, 'visit.extra', id, { ...b, from: v.toAt, to: v.extraTo });
    return upd;
  }
}
