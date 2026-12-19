import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { AttendanceService } from '../attendance/attendance.service';
import { audit } from '../common/audit';
import { dateOnly, hm, zonedTime } from '../common/time';

type VisitBody = { date?: string; from?: string; to?: string; client?: string; purpose?: string };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Client visits: the employee asks for hours away from the office during the shift; the admin approves. Approved time counts as work. */
@Controller()
export class VisitsController {
  constructor(private prisma: PrismaService, private notify: NotificationsService, private att: AttendanceService) {}

  @Kind('employee') @Get('me/visits')
  mine(@User() u: Principal) { return this.prisma.clientVisit.findMany({ where: { employeeId: u.id }, orderBy: { fromAt: 'desc' }, take: 60 }); }

  /** Checks the date and hours of a visit (`old`: the visit being changed). */
  private async times(employeeId: string, b: VisitBody, old?: { id: string }) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b?.date || '') || !HHMM.test(b.from || '') || !HHMM.test(b.to || '')) throw new BadRequestException('Choose the date and hours');
    if (hm(b.to!) <= hm(b.from!)) throw new BadRequestException('End time must be after start time');
    if (!b.client?.trim()) throw new BadRequestException('Enter the client name');
    const e = await this.prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { office: true } });
    const tz = e.office?.timezone || 'Asia/Kolkata', fromAt = zonedTime(b.date!, hm(b.from!), tz), toAt = zonedTime(b.date!, hm(b.to!), tz);
    const clash = await this.prisma.clientVisit.findFirst({ where: { ...(old ? { id: { not: old.id } } : {}), employeeId, status: { in: ['PENDING', 'APPROVED'] }, fromAt: { lt: toAt }, toAt: { gt: fromAt } } });
    if (clash) throw new BadRequestException(old ? 'There is already another visit in these hours' : 'You already have a visit in these hours');
    const time = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d);
    const text = (v: { date: Date; fromAt: Date; toAt: Date }) => `${v.date.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}, ${time(v.fromAt)} – ${time(v.toAt)}`;
    return { e, text, data: { date: dateOnly(b.date!), fromAt, toAt, client: b.client.trim().slice(0, 200), purpose: typeof b.purpose === 'string' ? b.purpose.trim().slice(0, 1000) || null : undefined } };
  }

  @Kind('employee') @Post('me/visits')
  async request(@User() u: Principal, @Body() b: VisitBody) {
    const { e, data } = await this.times(u.id, b);
    const v = await this.prisma.clientVisit.create({ data: { employeeId: u.id, ...data } });
    await this.notify.toAdmins('visit_request', 'Client visit request', `${e.name} (${e.employeeCode}) asked for a client visit to ${v.client} on ${b.date}, ${b.from}–${b.to}.`);
    return v;
  }

  @Kind('employee') @Delete('me/visits/:id')
  async cancel(@User() u: Principal, @Param('id') id: string) {
    const v = await this.prisma.clientVisit.findFirst({ where: { id, employeeId: u.id } });
    if (!v) throw new NotFoundException();
    this.own(v, 'cancel');
    const n = await this.prisma.clientVisit.updateMany({ where: { id, status: v.status }, data: { status: 'CANCELLED', decidedBy: null, decidedAt: new Date(), ...(v.extraStatus === 'PENDING' ? { extraStatus: 'REJECTED' } : {}) } });
    if (!n.count) throw new BadRequestException('This request was just answered. Open it again.');
    const e = await this.prisma.employee.findUnique({ where: { id: u.id } });
    if (v.status === 'APPROVED') await this.notify.toAdmins('visit_cancelled', 'Client visit cancelled', `${e?.name} (${e?.employeeCode}) cancelled the approved visit to ${v.client} on ${v.date.toISOString().slice(0, 10)}.`);
    return { ok: true };
  }

  /** The employee may change or cancel a waiting visit, and an approved one until it starts. */
  private own(v: { status: string; fromAt: Date }, what: 'change' | 'cancel') {
    if (v.status === 'APPROVED' && +v.fromAt <= Date.now()) throw new BadRequestException(`This visit has started. Ask your admin to ${what} it${what === 'change' ? ', or add extra time' : ''}.`);
    if (!['PENDING', 'APPROVED'].includes(v.status)) throw new BadRequestException(`This visit was already ${v.status.toLowerCase()}`);
  }

  /** Employee changes a visit: date, hours, client, purpose. An approved one needs approval again. */
  @Kind('employee') @Put('me/visits/:id')
  async edit(@User() u: Principal, @Param('id') id: string, @Body() b: VisitBody) {
    const v = await this.prisma.clientVisit.findFirst({ where: { id, employeeId: u.id } });
    if (!v) throw new NotFoundException();
    this.own(v, 'change');
    const { e, text, data } = await this.times(u.id, b, v);
    const n = await this.prisma.clientVisit.updateMany({ where: { id, status: v.status }, data: { ...data, status: 'PENDING', plannedTo: null, extraTo: null, extraStatus: null, extraReason: null, extraNote: null, changedAt: new Date(), changedBy: 'employee', changedFrom: text(v) } });
    if (!n.count) throw new BadRequestException('This request was just answered. Open it again.');
    await this.notify.toAdmins('visit_request', 'Client visit request changed', `${e.name} (${e.employeeCode}) changed the visit to ${data.client}: was ${text(v)}, now ${text(data)}.${v.status === 'APPROVED' ? ' It needs your approval again.' : ''}`);
    return { ok: true, status: 'PENDING' };
  }

  /** The visit took longer than approved: ask the admin for a later end time (from the visit history, also days later). */
  @Kind('employee') @Post('me/visits/:id/extra')
  async requestExtra(@User() u: Principal, @Param('id') id: string, @Body() b: { to: string; reason?: string }) {
    const v = await this.prisma.clientVisit.findFirst({ where: { id, employeeId: u.id }, include: { employee: { include: { office: true } } } });
    if (!v) throw new NotFoundException();
    if (v.status !== 'APPROVED') throw new BadRequestException('Extra time can be added to an approved visit only');
    if (+v.fromAt > Date.now()) throw new BadRequestException('This visit has not started yet');
    if (!HHMM.test(b?.to || '')) throw new BadRequestException('Choose the time the visit really ended');
    const tz = v.employee.office?.timezone || 'Asia/Kolkata', day = v.date.toISOString().slice(0, 10);
    const extraTo = zonedTime(day, hm(b.to), tz);
    if (+extraTo <= +v.toAt) throw new BadRequestException('The new end time must be after the approved end time');
    const clash = await this.prisma.clientVisit.findFirst({ where: { id: { not: id }, employeeId: u.id, status: { in: ['PENDING', 'APPROVED'] }, fromAt: { lt: extraTo }, toAt: { gt: v.toAt } } });
    if (clash) throw new BadRequestException('You already have another visit in these hours');
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { extraTo, extraStatus: 'PENDING', extraReason: typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) || null : null, extraNote: null } });
    const time = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d);
    await this.notify.toAdmins('visit_extra_request', v.extraStatus === 'PENDING' ? 'Extra client visit time changed' : 'Extra client visit time', `${v.employee.name} (${v.employee.employeeCode}) asked for extra time at ${v.client} on ${day}: ${time(v.toAt)} to ${time(extraTo)}.`);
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
    if (v.status === 'CANCELLED') throw new BadRequestException('This visit was cancelled');
    if (v.status === b.status) throw new BadRequestException(`This visit is already ${b.status.toLowerCase()}`);
    const back = v.status === 'APPROVED'; // an approval is taken back
    if (b.status === 'APPROVED' && v.status === 'REJECTED' && (await this.prisma.clientVisit.findFirst({ where: { id: { not: id }, employeeId: v.employeeId, status: 'APPROVED', fromAt: { lt: v.toAt }, toAt: { gt: v.fromAt } } })))
      throw new BadRequestException('Another approved visit is in these hours');
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { ...(back && v.extraStatus === 'PENDING' ? { extraStatus: 'REJECTED' } : {}), status: b.status, adminNote: b.note?.slice(0, 500), decidedBy: u.id, decidedAt: new Date() } });
    await this.att.applyVisit(upd);
    await this.notify.toEmployee(v.employeeId, b.status === 'APPROVED' ? 'visit_approved' : 'visit_rejected', back ? 'Approved client visit was rejected' : `Client visit ${b.status.toLowerCase()}`,
      `${v.client}: ${b.status === 'APPROVED' ? 'the hours count as work' : back ? 'these hours do not count as work any more. Your day was calculated again' : 'time away counts as a break'}.${b.note ? ` Note: ${b.note}` : ''}`);
    await audit(this.prisma, u, 'visit.decide', id, { ...b, before: v.status });
    return upd;
  }

  /**
   * Admin sets the date and hours of a waiting or approved visit, also adding time without a request. An approved visit
   * stays approved and the day is counted again. `approve`: approve a waiting one with these hours.
   */
  @Kind('admin') @Put('visits/:id')
  async adminEdit(@User() u: Principal, @Param('id') id: string, @Body() b: VisitBody & { note?: string; approve?: boolean }) {
    const v = await this.scoped(u, id);
    if (!['PENDING', 'APPROVED'].includes(v.status)) throw new BadRequestException('Only waiting or approved visits can be changed');
    const { text, data } = await this.times(v.employeeId, { ...b, client: b.client ?? v.client }, v);
    const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null, was = text(v), moved = +data.date !== +v.date || +data.fromAt !== +v.fromAt;
    const none = { extraTo: null, extraStatus: null, extraReason: null, extraNote: null };
    let extra: any = {};
    if (v.status === 'APPROVED') {
      if (moved) extra = { ...none, plannedTo: null };
      else if (+data.toAt > +v.toAt) extra = { plannedTo: v.plannedTo ?? v.toAt, extraTo: data.toAt, extraStatus: 'APPROVED', extraNote: note }; // extra time given by the admin, or an answer to the request
      else if (+data.toAt < +v.toAt) extra = v.plannedTo && +data.toAt > +v.plannedTo ? (v.extraStatus === 'PENDING' ? {} : { extraTo: data.toAt }) : { plannedTo: null, ...(v.extraStatus === 'PENDING' ? {} : none) };
    }
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { ...data, ...extra, ...(note ? { adminNote: note } : {}), changedAt: new Date(), changedBy: 'admin', changedFrom: was } });
    if (v.status === 'APPROVED') {
      if (moved || +data.toAt < +v.toAt) await this.att.applyVisit({ ...v, status: 'REJECTED' }); // the old hours go first
      await this.att.applyVisit(upd);
    }
    await this.notify.toEmployee(v.employeeId, 'visit_changed', 'Your client visit was changed by your admin', `${upd.client}: was ${was}, now ${text(upd)}.${v.status === 'APPROVED' ? ' These hours count as work.' : b.approve ? '' : ' It is still waiting for approval.'}${note ? ` Note: ${note}` : ''}`);
    await audit(this.prisma, u, 'visit.edit', id, { from: was, to: text(upd), note });
    return b.approve === true && v.status === 'PENDING' ? this.decide(u, id, { status: 'APPROVED', note: note ?? undefined }) : upd;
  }

  /** Admin cancels a waiting or approved visit; a finished day is counted again without it. */
  @Kind('admin') @Post('visits/:id/cancel')
  async adminCancel(@User() u: Principal, @Param('id') id: string, @Body() b: { note?: string }) {
    const v = await this.scoped(u, id);
    if (!['PENDING', 'APPROVED'].includes(v.status)) throw new BadRequestException('Only waiting or approved visits can be cancelled');
    const note = typeof b?.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null;
    const upd = await this.prisma.clientVisit.update({ where: { id }, data: { status: 'CANCELLED', decidedBy: u.id, decidedAt: new Date(), ...(note ? { adminNote: note } : {}), ...(v.extraStatus === 'PENDING' ? { extraStatus: 'REJECTED' } : {}) } });
    if (v.status === 'APPROVED') await this.att.applyVisit({ ...v, status: 'REJECTED' });
    await this.notify.toEmployee(v.employeeId, 'visit_cancelled', 'Client visit cancelled by your admin', `${v.client}, ${v.date.toISOString().slice(0, 10)}: these hours do not count as work.${note ? ` Note: ${note}` : ''}`);
    await audit(this.prisma, u, 'visit.cancel', id, { before: v.status, note });
    return upd;
  }

  private async scoped(u: Principal, id: string) {
    const v = await this.prisma.clientVisit.findUnique({ where: { id } });
    if (!v || !(await this.prisma.employee.findFirst({ where: { id: v.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    return v;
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
