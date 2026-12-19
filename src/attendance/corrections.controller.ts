import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { audit } from '../common/audit';
import { dateOnly, hm, localParts, zonedTime } from '../common/time';
import { AttendanceService } from './attendance.service';

type Ask = { date?: string; from?: string; to?: string; reason?: string };
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Time corrections: the employee chooses a day of the running month (until its last day), the time that is missing and
 * why; once the admin approves, that time counts as worked and the day's hours, late time and loss of pay are counted again.
 */
@Controller()
export class CorrectionsController {
  constructor(private prisma: PrismaService, private notify: NotificationsService, private att: AttendanceService) {}

  private async check(employeeId: string, b: Ask, id?: string) {
    const e = await this.prisma.employee.findUniqueOrThrow({ where: { id: employeeId }, include: { office: true } });
    const tz = e.office?.timezone || 'Asia/Kolkata', today = localParts(new Date(), tz).date, day = b?.date || '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new BadRequestException('Choose the day');
    if (day > today) throw new BadRequestException('This day has not come yet');
    if (day.slice(0, 7) !== today.slice(0, 7)) throw new BadRequestException('Corrections can be asked for until the last day of the month. Ask your admin about an earlier month.');
    if (e.joinedAt && localParts(e.joinedAt, tz).date > day) throw new BadRequestException('You had not joined on this day');
    if (!HHMM.test(b.from || '') || !HHMM.test(b.to || '')) throw new BadRequestException('Choose the time');
    if (hm(b.to!) <= hm(b.from!)) throw new BadRequestException('The end must be after the start');
    const reason = typeof b.reason === 'string' ? b.reason.trim().slice(0, 500) : '';
    if (reason.length < 3) throw new BadRequestException('Write the reason');
    const fromAt = zonedTime(day, hm(b.from!), tz), toAt = zonedTime(day, hm(b.to!), tz);
    if (+toAt > Date.now()) throw new BadRequestException('Choose a time that is already over');
    const clash = await this.prisma.timeCorrection.findFirst({ where: { employeeId, ...(id ? { id: { not: id } } : {}), status: { in: ['PENDING', 'APPROVED'] }, fromAt: { lt: toAt }, toAt: { gt: fromAt } } });
    if (clash) throw new BadRequestException(`You already asked for this time (${clash.status.toLowerCase()})`);
    return { e, text: `${day}, ${b.from}–${b.to}`, data: { date: dateOnly(day), fromAt, toAt, reason } };
  }

  @Kind('employee') @Get('me/corrections')
  mine(@User() u: Principal) { return this.prisma.timeCorrection.findMany({ where: { employeeId: u.id }, orderBy: { fromAt: 'desc' }, take: 100 }); }

  @Kind('employee') @Post('me/corrections')
  async ask(@User() u: Principal, @Body() b: Ask) {
    const { e, text, data } = await this.check(u.id, b);
    const r = await this.prisma.timeCorrection.create({ data: { employeeId: u.id, ...data } });
    await this.notify.toAdmins('correction_request', 'Time correction request', `${e.name} (${e.employeeCode}) asks to count ${text}. Reason: ${data.reason.slice(0, 160)}`);
    return r;
  }

  /** Only while it waits. */
  @Kind('employee') @Put('me/corrections/:id')
  async edit(@User() u: Principal, @Param('id') id: string, @Body() b: Ask) {
    if (!(await this.prisma.timeCorrection.findFirst({ where: { id, employeeId: u.id } }))) throw new NotFoundException();
    const { e, text, data } = await this.check(u.id, b, id);
    const n = await this.prisma.timeCorrection.updateMany({ where: { id, employeeId: u.id, status: 'PENDING' }, data });
    if (!n.count) throw new BadRequestException('This request was already answered');
    await this.notify.toAdmins('correction_request', 'Time correction request changed', `${e.name} (${e.employeeCode}) now asks to count ${text}. Reason: ${data.reason.slice(0, 160)}`);
    return { ok: true };
  }

  @Kind('employee') @Delete('me/corrections/:id')
  async cancel(@User() u: Principal, @Param('id') id: string) {
    const n = await this.prisma.timeCorrection.updateMany({ where: { id, employeeId: u.id, status: 'PENDING' }, data: { status: 'CANCELLED', decidedAt: new Date() } });
    if (!n.count) throw new BadRequestException('Only waiting requests can be cancelled');
    return { ok: true };
  }

  @Kind('admin') @Get('attendance/corrections')
  list(@User() u: Principal, @Query('status') status?: string, @Query('employeeId') employeeId?: string) {
    return this.prisma.timeCorrection.findMany({
      where: { status: status || undefined, employeeId: employeeId || undefined, employee: employeeScope(u) }, orderBy: [{ date: 'desc' }, { createdAt: 'desc' }], take: 300,
      include: { employee: { select: { id: true, name: true, employeeCode: true, records: { where: { date: { gte: new Date(Date.now() - 62 * 864e5) } }, select: { date: true, status: true, checkIn: true, checkOut: true, workMinutes: true, lateMinutes: true, arrivalLateMin: true, needMinutes: true } } } } },
    }).then(rows => rows.map(({ employee: { records, ...employee }, ...r }) => ({ ...r, employee, record: records.find(x => +x.date === +r.date) ?? null })));
  }

  /** Approve (also with another time), reject, or take an approval back. The day is counted again. */
  @Kind('admin') @Patch('attendance/corrections/:id')
  async decide(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; from?: string; to?: string; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const r = await this.prisma.timeCorrection.findFirst({ where: { id, employee: employeeScope(u) }, include: { employee: { include: { office: true } } } });
    if (!r) throw new NotFoundException();
    if (r.status === b.status) throw new BadRequestException(`This request is already ${r.status.toLowerCase()}`);
    if (r.status === 'CANCELLED') throw new BadRequestException('This request was cancelled');
    const tz = r.employee.office?.timezone || 'Asia/Kolkata', day = r.date.toISOString().slice(0, 10), clock = (d: Date) => { const m = localParts(d, tz).minutes; return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; };
    const from = b.from || clock(r.fromAt), to = b.to || clock(r.toAt), note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null;
    if (!HHMM.test(from) || !HHMM.test(to) || hm(to) <= hm(from)) throw new BadRequestException('The end must be after the start');
    const fromAt = zonedTime(day, hm(from), tz), toAt = zonedTime(day, hm(to), tz);
    const n = await this.prisma.timeCorrection.updateMany({ where: { id, status: r.status }, data: { status: b.status, adminNote: note, decidedBy: u.id, decidedAt: new Date(), ...(b.status === 'APPROVED' ? { fromAt, toAt } : {}) } });
    if (!n.count) throw new BadRequestException('This request was just answered by someone else');
    const look = async () => { const x = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: r.employeeId, date: r.date } }, select: { status: true, workMinutes: true, lateMinutes: true, checkIn: true, checkOut: true } }); return { [day]: x }; };
    const before = await look();
    if (b.status === 'APPROVED') {
      try { await this.att.addWorkedTime(u.id, r.employeeId, day, [{ from, to }], `Your request: ${r.reason.slice(0, 200)}${note ? `. Admin: ${note}` : ''}`); } catch (err) { await this.prisma.timeCorrection.update({ where: { id }, data: { status: r.status, decidedBy: null, decidedAt: null } }); throw err; }
      const a = await this.prisma.attendanceAdjustment.findFirst({ where: { employeeId: r.employeeId, fromAt, toAt }, orderBy: { createdAt: 'desc' } });
      await this.prisma.timeCorrection.update({ where: { id }, data: { adjustmentId: a?.id ?? null } });
    } else {
      if (r.adjustmentId) await this.att.removeWorkedTime(r.adjustmentId).catch(e => { if (!(e instanceof NotFoundException)) throw e; }); // the admin may have undone the day already
      await this.notify.toEmployee(r.employeeId, 'correction_rejected', 'Time correction rejected', `${day}, ${from}–${to}: this time is not counted${r.status === 'APPROVED' ? ' any more. The day was calculated again' : ''}.${note ? ` Note: ${note}` : ''}`);
    }
    await audit(this.prisma, u, 'attendance.correction', r.employeeId, { status: b.status, from, to, note: note ?? r.reason, dates: [day], before, after: await look() });
    return { ok: true };
  }
}
