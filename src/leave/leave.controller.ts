import { leaveTime } from '../attendance/rules';
import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { audit } from '../common/audit';
import { LeaveService, cleanPolicy, dayWeight, partName, r2, requestDates } from './leave.service';
import { dateOnly, hm, shiftTimes } from '../common/time';
import { randomUUID } from 'crypto';
import { AttendanceService } from '../attendance/attendance.service';
import { greetingLook, officialHolidays } from '../events/events.controller';

const KINDS = ['LEAVE', 'EXTRA', 'WFH'] as const;
type ReqKind = typeof KINDS[number];
const kindLabel = (k: string, type?: string | null) => (k === 'WFH' ? 'work from home' : k === 'EXTRA' ? `extra leave${type ? ` (${type})` : ''}` : type || 'leave');

interface Part { half: string | null; leaveFrom: string | null; leaveTo: string | null; weight: number }
type PartBody = { kind?: string; half?: string | null; parts?: Record<string, string> };
type EditBody = PartBody & { leaveTypeId?: string; dates?: string[]; reason?: string; note?: string; acceptLop?: boolean };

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
  constructor(private prisma: PrismaService, private notify: NotificationsService, private leave: LeaveService, private att: AttendanceService) {}

  /** Reasons employees pick (Casual, Sick, Other...). All draw from the one leave pool. */
  @Get('types') types() { return this.prisma.leaveType.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }); }

  @Kind('admin') @Post('types')
  async addType(@User() u: Principal, @Body() b: any) {
    const name = typeof b?.name === 'string' ? b.name.trim().slice(0, 60) : '';
    if (!name) throw new BadRequestException('Name is required');
    const t = await this.prisma.leaveType.create({ data: { name, daysYear: 0 } });
    await audit(this.prisma, u, 'leave.type_create', t.id, { name });
    return t;
  }

  @Kind('admin') @Patch('types/:id')
  async updateType(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    const name = typeof b?.name === 'string' ? b.name.trim().slice(0, 60) : '';
    if (!name) throw new BadRequestException('Name is required');
    const t = await this.prisma.leaveType.update({ where: { id }, data: { name } });
    await audit(this.prisma, u, 'leave.type_update', id, { name });
    return t;
  }

  @Kind('admin') @Delete('types/:id')
  async deleteType(@User() u: Principal, @Param('id') id: string) {
    if (await this.prisma.leaveRequest.count({ where: { leaveTypeId: id } })) throw new BadRequestException('This reason is used by earlier requests, so it can\'t be deleted.');
    await this.prisma.leaveType.delete({ where: { id } });
    await audit(this.prisma, u, 'leave.type_delete', id);
    return { ok: true };
  }

  /** The company leave pool: yearly days, per month (null = yearly / 12), monthly limit, carry forward. */
  @Get('policy')
  async policy() { return { ...(await this.leave.globalPolicy()), absentUsesLeave: await this.leave.setting('absentUsesLeave', true) }; }

  @Kind('admin') @Put('policy')
  async savePolicy(@User() u: Principal, @Body() b: any) {
    const p = { ...(await this.leave.globalPolicy()), ...cleanPolicy(b) };
    await this.prisma.setting.upsert({ where: { key: 'leavePolicy' }, create: { key: 'leavePolicy', value: p as any }, update: { value: p as any } });
    await this.prisma.leavePolicy.update({ where: { id: (await this.leave.defaultPolicyRow()).id }, data: { ...p, monthCredits: p.monthCredits ?? [] } });
    if (typeof b?.absentUsesLeave === 'boolean') await this.prisma.setting.upsert({ where: { key: 'absentUsesLeave' }, create: { key: 'absentUsesLeave', value: b.absentUsesLeave }, update: { value: b.absentUsesLeave } });
    await audit(this.prisma, u, 'leave.policy_update', undefined, b);
    return this.policy();
  }

  // ---- Named leave policies

  /** Every named policy with how many employees follow it (employees without one follow the default). */
  @Kind('admin') @Get('policies')
  async policies() {
    const def = await this.leave.defaultPolicyRow();
    const [rows, none] = await Promise.all([
      this.prisma.leavePolicy.findMany({ orderBy: [{ isDefault: 'desc' }, { name: 'asc' }], include: { _count: { select: { employees: true } } } }),
      this.prisma.employee.count({ where: { leavePolicyId: null } }),
    ]);
    return rows.map(({ _count, ...r }) => ({ ...r, monthlyAccrual: Math.round((r.monthly ?? r.yearly / 12) * 100) / 100, employees: _count.employees + (r.id === def.id ? none : 0) }));
  }

  private policyData(b: any, partial: boolean) {
    const data: any = { ...cleanPolicy(b) };
    if ('monthCredits' in data) data.monthCredits = data.monthCredits ?? []; // the database keeps an empty list for "same every month"
    if (typeof b?.name === 'string') {
      const name = b.name.trim();
      if (!name || name.length > 60) throw new BadRequestException('Give the policy a name (up to 60 characters)');
      data.name = name;
    } else if (!partial) throw new BadRequestException('Give the policy a name');
    return data;
  }

  @Kind('admin') @Post('policies')
  async addPolicy(@User() u: Principal, @Body() b: any) {
    const data = this.policyData(b, false);
    if (await this.prisma.leavePolicy.findUnique({ where: { name: data.name } })) throw new BadRequestException('A policy with this name already exists');
    await this.leave.defaultPolicyRow();
    const r = await this.prisma.leavePolicy.create({ data });
    await audit(this.prisma, u, 'leave.policy_create', undefined, r);
    return r;
  }

  /** Edit or rename a policy; `isDefault: true` makes it the default. Changes apply to every employee on it. */
  @Kind('admin') @Patch('policies/:id')
  async updatePolicy(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    const data = this.policyData(b, true);
    if (data.name && (await this.prisma.leavePolicy.findFirst({ where: { name: data.name, id: { not: id } } }))) throw new BadRequestException('A policy with this name already exists');
    if (b?.isDefault === true) await this.prisma.leavePolicy.updateMany({ where: { isDefault: true, id: { not: id } }, data: { isDefault: false } });
    const r = await this.prisma.leavePolicy.update({ where: { id }, data: { ...data, ...(b?.isDefault === true ? { isDefault: true } : {}) } }).catch(() => { throw new NotFoundException(); });
    await audit(this.prisma, u, 'leave.policy_edit', undefined, { id, ...b });
    return r;
  }

  /** Delete a policy (not the default): its employees move to the default policy. */
  @Kind('admin') @Delete('policies/:id')
  async deletePolicy(@User() u: Principal, @Param('id') id: string) {
    const r = await this.prisma.leavePolicy.findUnique({ where: { id } });
    if (!r) throw new NotFoundException();
    if (r.isDefault) throw new BadRequestException('Make another policy the default first');
    await this.prisma.employee.updateMany({ where: { leavePolicyId: id }, data: { leavePolicyId: null } });
    await this.prisma.leavePolicy.delete({ where: { id } });
    await audit(this.prisma, u, 'leave.policy_delete', undefined, { id, name: r.name });
    return { ok: true };
  }

  /** Put employees on a policy (null policy = the default). */
  @Kind('admin') @Post('policies/assign')
  async assignPolicy(@User() u: Principal, @Body() b: { policyId: string | null; employeeIds: string[] }) {
    if (!Array.isArray(b?.employeeIds) || !b.employeeIds.length) throw new BadRequestException('Choose employees');
    if (b.policyId && !(await this.prisma.leavePolicy.findUnique({ where: { id: b.policyId } }))) throw new NotFoundException();
    const def = await this.leave.defaultPolicyRow();
    const policyId = b.policyId && b.policyId !== def.id ? b.policyId : null;
    const res = await this.prisma.employee.updateMany({ where: { id: { in: b.employeeIds }, ...employeeScope(u) }, data: { leavePolicyId: policyId } });
    await audit(this.prisma, u, 'leave.policy_assign', undefined, b);
    return { updated: res.count };
  }

  /** One employee's policy: company values, their own changes (override) and the result. */
  @Kind('admin') @Get('policy/:employeeId')
  async employeePolicy(@User() u: Principal, @Param('employeeId') id: string) {
    await this.scoped(u, id);
    const { global, override, effective, policyId, policyName, assigned } = await this.leave.policyFor(id);
    return { global, override, effective, policyId, policyName, assigned };
  }

  /** Sets this employee's own values. Keys left out use the company policy; an empty body resets everything. */
  @Kind('admin') @Put('policy/:employeeId')
  async saveEmployeePolicy(@User() u: Principal, @Param('employeeId') id: string, @Body() b: any) {
    await this.scoped(u, id);
    const o = cleanPolicy(b);
    await this.prisma.employee.update({ where: { id }, data: { leavePolicy: Object.keys(o).length ? (o as any) : Prisma.DbNull } });
    await audit(this.prisma, u, 'leave.employee_policy', id, o);
    return this.employeePolicy(u, id);
  }

  /** Balance of every employee (for the employee list). */
  @Kind('admin') @Get('balances')
  async balances(@User() u: Principal, @Query('year') year?: string) {
    const y = +(year || new Date().getUTCFullYear());
    const emps = await this.prisma.employee.findMany({ where: { ...employeeScope(u) }, select: { id: true } });
    return Promise.all(emps.map(e => this.leave.brief(e.id, y)));
  }

  private async scoped(u: Principal, id: string) {
    const e = await this.prisma.employee.findFirst({ where: { id, ...employeeScope(u) } });
    if (!e) throw new NotFoundException();
    return e;
  }

  /** Employee: yearly leave, used, remaining this month, loss of pay. */
  @Kind('employee') @Get('summary')
  mySummary(@User() u: Principal, @Query('year') year?: string) { return this.leave.summary(u.id, +(year || new Date().getUTCFullYear())); }

  @Kind('admin') @Get('summary/:employeeId')
  async summary(@User() u: Principal, @Param('employeeId') id: string, @Query('year') year?: string) {
    await this.scoped(u, id);
    return this.leave.summary(id, +(year || new Date().getUTCFullYear()));
  }

  /**
   * What each chosen date is: full day, FIRST / SECOND half, or hours "10:00-12:00". `parts` per date, or one `half` for
   * all (older apps). Hours must lie in the shift; hours over the whole shift are a full day.
   */
  private async partsOf(employeeId: string, b: PartBody): Promise<(date: string) => Part> {
    const FULL: Part = { half: null, leaveFrom: null, leaveTo: null, weight: 1 };
    if (b.kind === 'WFH') return () => FULL;
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { shift: true } });
    const t = shiftTimes(e?.shift), full = e?.shift?.minWorkMinutes || 480;
    const read = (v: any): Part => {
      if (v == null || v === '' || v === 'FULL') return FULL;
      if (v === 'FIRST' || v === 'SECOND') return { half: v, leaveFrom: null, leaveTo: null, weight: 0.5 };
      const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(String(v));
      if (!m) throw new BadRequestException('Choose full day, morning, evening or the hours');
      const [leaveFrom, leaveTo] = String(v).split('-'), at = (x: string) => (hm(x) < t.start && t.end > 1440 ? hm(x) + 1440 : hm(x)), a = at(leaveFrom), z = at(leaveTo);
      if (z <= a) throw new BadRequestException('The leave must end after it starts');
      if (a < t.start || z > t.end) throw new BadRequestException(`Choose hours inside your shift (${e?.shift?.startTime || '09:30'} to ${e?.shift?.endTime || '18:30'})`);
      return z - a >= full ? FULL : { half: 'HOURS', leaveFrom, leaveTo, weight: (z - a) / full };
    };
    const all = read(b.half), per = new Map(Object.entries(b.parts || {}).map(([d, v]) => [d, read(v)]));
    return d => per.get(d) ?? all;
  }

  /** Employee: before sending, how many of these days are paid and how many loss of pay. */
  @Kind('employee') @Post('preview')
  async preview(@User() u: Principal, @Body() b: PartBody & { id?: string; dates?: string[]; fromDate?: string; toDate?: string }) {
    const all = datesFrom(b), old = b.id ? await this.together(b.id, { employeeId: u.id }) : []; // changing a request: its own days are free again
    if (b.kind && b.kind !== 'LEAVE') { const days = await this.leave.workingDays(u.id, all); return { days: days.length, paid: 0, lop: 0, paidDates: [], lopDates: [], skipped: all.length - days.length }; }
    const part = await this.partsOf(u.id, b), w = (l: string[]) => r2(l.reduce((t, d) => t + part(d).weight, 0));
    const { days, paid, lop } = await this.leave.split(u.id, all, old.map(r => r.id), d => part(d).weight);
    return { days: w(days), paid: w(paid), lop: w(lop), paidDates: paid, lopDates: lop, skipped: all.length - days.length };
  }

  @Get('requests')
  async list(@User() u: Principal, @Query() q: { status?: string; employeeId?: string; kind?: string }) {
    const where: any = u.kind === 'employee' ? { employeeId: u.id } : { employee: employeeScope(u), employeeId: q.employeeId || undefined };
    if (q.status) where.status = q.status;
    if (q.kind) where.kind = q.kind;
    const rows = await this.prisma.leaveRequest.findMany({ where, include: { leaveType: true, employee: { select: { name: true, employeeCode: true, shift: { select: { startTime: true, endTime: true, minWorkMinutes: true } } } } }, orderBy: { createdAt: 'desc' } });
    return rows.map(({ employee: { shift, ...employee }, ...r }) => ({ ...r, employee, time: leaveTime(r, shift) })); // time: from, to and hours of one day
  }

  /**
   * Checks a request and works out its days. LEAVE: paid from the pool where the month allows it, the rest loss of pay.
   * EXTRA: more leave than the balance allows (e.g. sick); reason needed; the admin decides paid or loss of pay.
   * WFH: work from home on these days; reason needed. `old`: the rows this replaces; `admin`: set by the admin, no WFH limit.
   */
  private async plan(employeeId: string, kind: ReqKind, b: EditBody & { fromDate?: string; toDate?: string }, old: string[] = [], admin = false) {
    const type = b.leaveTypeId ? await this.prisma.leaveType.findUnique({ where: { id: b.leaveTypeId } }) : null;
    if (b.leaveTypeId && !type) throw new BadRequestException('Unknown leave reason');
    if (kind === 'EXTRA' && !type) throw new BadRequestException('Choose the kind of leave (e.g. Sick, Other)');
    const all = datesFrom(b), part = await this.partsOf(employeeId, { ...b, kind }), sum = (l: string[]) => r2(l.reduce((t, d) => t + part(d).weight, 0));
    let days: string[], paid: string[] = [], lop: string[] = [];
    if (kind === 'LEAVE') ({ days, paid, lop } = await this.leave.split(employeeId, all, old, d => part(d).weight));
    else days = await this.leave.workingDays(employeeId, all);
    if (!days.length) throw new BadRequestException('The chosen days are holidays or weekly offs');
    if (kind === 'WFH' && !admin) {
      // Monthly work-from-home limit (approved + waiting days), per month of the chosen days.
      const byMonth = new Map<string, number>();
      for (const d of days) byMonth.set(d.slice(0, 7), (byMonth.get(d.slice(0, 7)) || 0) + 1);
      for (const [ym, n] of byMonth) {
        const w = await this.leave.wfhMonth(employeeId, +ym.slice(0, 4), +ym.slice(5, 7), old);
        if (w.limit != null && w.used + w.pending + n > w.limit) {
          const mon = new Date(ym + '-01T00:00:00Z').toLocaleString('en-IN', { month: 'long', timeZone: 'UTC' });
          throw new BadRequestException(`You can work from home ${w.limit} day(s) in ${mon}. ${w.left ? `${w.left} left.` : 'None left.'}${w.pending ? ` (${w.pending} waiting for approval)` : ''}`);
        }
      }
    }
    const overlap = await this.prisma.leaveRequest.findFirst({ where: { employeeId, ...(old.length ? { id: { notIn: old } } : {}), status: { in: ['PENDING', 'APPROVED'] }, OR: [{ dates: { hasSome: days.map(dateOnly) } }, { dates: { isEmpty: true }, fromDate: { lte: dateOnly(days[days.length - 1]) }, toDate: { gte: dateOnly(days[0]) } }] } });
    if (overlap) throw new BadRequestException(`${admin ? 'There is already' : 'You already have'} a ${kindLabel(overlap.kind)} request on one of these days`);
    if (lop.length && !b.acceptLop && b.dates && !admin) throw new BadRequestException(`${sum(lop)} of these days would be loss of pay. Confirm to send.`);
    // One row per kind of part (full days, mornings, evenings, each time range), answered together by the admin.
    const groups = new Map<string, string[]>();
    for (const d of days) { const p = part(d), k = [p.half, p.leaveFrom, p.leaveTo].join('|'); groups.set(k, [...(groups.get(k) || []), d]); }
    const groupId = groups.size > 1 ? randomUUID() : null;
    const rows = [...groups.values()].map(list => {
      const p = part(list[0]), inPaid = list.filter(d => paid.includes(d)), inLop = list.filter(d => lop.includes(d));
      return { employeeId, kind, groupId, half: p.half, leaveFrom: p.leaveFrom, leaveTo: p.leaveTo, weight: p.half ? p.weight : null, leaveTypeId: kind === 'WFH' ? null : type?.id ?? null, dates: list.map(dateOnly), fromDate: dateOnly(list[0]), toDate: dateOnly(list[list.length - 1]), paidDays: sum(inPaid), lopDays: sum(inLop), lopDates: inLop.map(dateOnly) };
    });
    const text = days.map(d => (part(d).half ? `${d} (${partName(part(d))})` : d)).join(', ');
    return { days, lop, rows, text, total: sum(days), lopTotal: sum(lop), type };
  }

  private reasonOf(kind: ReqKind, v: any) {
    const reason = typeof v === 'string' ? v.trim().slice(0, 1000) : '';
    if (kind !== 'LEAVE' && reason.length < 3) throw new BadRequestException(kind === 'WFH' ? 'Write why you need to work from home' : 'Write the reason for the extra leave');
    return reason;
  }

  @Kind('employee') @Post('requests')
  async request(@User() u: Principal, @Body() b: EditBody & { fromDate?: string; toDate?: string }) {
    const kind: ReqKind = KINDS.includes(b.kind as any) ? (b.kind as ReqKind) : 'LEAVE', reason = this.reasonOf(kind, b.reason);
    const p = await this.plan(u.id, kind, b), made = [];
    for (const data of p.rows) made.push(await this.prisma.leaveRequest.create({ data: { ...data, reason: reason || null }, include: { employee: true, leaveType: true } }));
    const r = made[0];
    const title = kind === 'WFH' ? 'New work from home request' : kind === 'EXTRA' ? 'New extra leave request' : 'New leave request';
    await this.notify.toAdmins(kind === 'WFH' ? 'wfh_request' : 'leave_request', title, `${r.employee.name} (${r.employee.employeeCode}) asked for ${kindLabel(kind, r.leaveType?.name)} for ${p.total} day(s): ${p.text}${p.lop.length ? ` (${p.lopTotal} loss of pay)` : ''}${reason ? `. Reason: ${reason.slice(0, 160)}` : ''}.`);
    return r;
  }

  /** The rows of one request: dates with different parts asked for together are separate rows. */
  private async together(id: string, where: { employeeId?: string } = {}) {
    const r = await this.prisma.leaveRequest.findFirst({ where: { id, ...where } });
    if (!r) throw new NotFoundException();
    return r.groupId ? this.prisma.leaveRequest.findMany({ where: { groupId: r.groupId, status: r.status }, orderBy: { fromDate: 'asc' } }) : [r];
  }

  /** "17 Dec, 19 Dec (morning)": what a request was before it was changed. */
  private asText(rows: any[]) {
    return rows.flatMap(r => requestDates(r).map(d => ({ d, t: `${new Date(d + 'T00:00:00Z').toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' })}${r.half ? ` (${partName(r)})` : ''}` }))).sort((a, b) => a.d.localeCompare(b.d)).map(x => x.t).join(', ');
  }

  /** Puts new rows in place of the old ones, in one step. The first rows keep their ids and when they were asked for. */
  private async replace(old: any[], rows: any[], more: any) {
    const was = this.asText(old);
    await this.prisma.$transaction(async tx => {
      const gone = await tx.leaveRequest.deleteMany({ where: { id: { in: old.map(r => r.id) }, status: old[0].status } });
      if (gone.count !== old.length) throw new BadRequestException('This request was just answered. Open it again.');
      for (const [i, data] of rows.entries()) await tx.leaveRequest.create({ data: { ...data, ...(old[i] ? { id: old[i].id } : {}), createdAt: old[0].createdAt, changedAt: new Date(), changedFrom: was, ...more } });
    });
    return was;
  }

  /**
   * Employee changes their own request: dates, full / half day or hours, kind of leave, reason. A waiting request stays
   * waiting. An approved one that has not started needs the admin's approval again; until then its days are not leave.
   */
  @Kind('employee') @Put('requests/:id')
  async edit(@User() u: Principal, @Param('id') id: string, @Body() b: EditBody) {
    const old = await this.together(id, { employeeId: u.id }), r = old[0], kind = r.kind as ReqKind, approved = r.status === 'APPROVED';
    if (!approved && r.status !== 'PENDING') throw new BadRequestException(`This request was ${r.status.toLowerCase()}. Send a new one.`);
    if (approved && old.some(x => requestDates(x)[0] <= new Date().toISOString().slice(0, 10))) throw new BadRequestException('This leave has started. Ask your admin to change it.');
    const reason = this.reasonOf(kind, b.reason ?? r.reason), p = await this.plan(u.id, kind, b, old.map(x => x.id));
    const was = await this.replace(old, p.rows, { reason: reason || null, status: 'PENDING', changedBy: 'employee' });
    if (approved) await this.undoDays(old);
    const e = await this.prisma.employee.findUnique({ where: { id: u.id } });
    await this.notify.toAdmins(kind === 'WFH' ? 'wfh_request' : 'leave_request', `${kind === 'WFH' ? 'Work from home' : 'Leave'} request changed`, `${e?.name} (${e?.employeeCode}) changed ${approved ? 'an approved' : 'a waiting'} ${kindLabel(kind, p.type?.name)} request from ${was} to ${p.text}${p.lop.length ? ` (${p.lopTotal} loss of pay)` : ''}.${approved ? ' It needs your approval again.' : ''}`);
    return { ok: true, status: 'PENDING', days: p.total };
  }

  /** Admin changes a waiting or approved request. Approved stays approved: balance and days are worked out again. */
  @Kind('admin') @Put('requests/:id/edit')
  async adminEdit(@User() u: Principal, @Param('id') id: string, @Body() b: EditBody) {
    const old = await this.together(id), r = old[0], kind = r.kind as ReqKind, approved = r.status === 'APPROVED';
    await this.scoped(u, r.employeeId);
    if (!approved && r.status !== 'PENDING') throw new BadRequestException('Only waiting or approved requests can be changed');
    const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null;
    const p = await this.plan(r.employeeId, kind, { ...b, leaveTypeId: b.leaveTypeId || r.leaveTypeId || undefined }, old.map(x => x.id), true);
    if (approved && kind === 'EXTRA') for (const x of p.rows) { // keeps the admin's answer: paid or loss of pay
      const n = r2(x.dates.length * dayWeight(x));
      Object.assign(x, r.extraPaid ? { paidDays: n } : { lopDays: n, lopDates: x.dates });
    }
    const was = await this.replace(old, p.rows, { reason: r.reason, status: r.status, decidedBy: approved ? u.id : null, decidedAt: approved ? new Date() : null, extraPaid: r.extraPaid, adminNote: note ?? r.adminNote, changedBy: 'admin' });
    if (approved) {
      await this.undoDays(old);
      for (const x of p.rows) await this.applyDays(x, x.dates.map(d => d.toISOString().slice(0, 10)), x.lopDates.map(d => d.toISOString().slice(0, 10)));
    }
    const what = kindLabel(kind, p.type?.name), sum = (k: 'paidDays' | 'lopDays') => r2(p.rows.reduce((t, x) => t + x[k], 0));
    await this.notify.toEmployee(r.employeeId, `${kind === 'WFH' ? 'wfh' : 'leave'}_changed`, `Your ${what} was changed by your admin`,
      `It was ${was}. Now: ${p.text}${kind === 'WFH' || !approved ? '' : ` (${sum('paidDays')} paid, ${sum('lopDays')} loss of pay)`}.${approved ? '' : ' It is still waiting for approval.'}${note ? ` Note: ${note}` : ''}`);
    await audit(this.prisma, u, 'leave.edit', id, { from: was, to: p.text, note });
    return { ok: true, status: r.status, days: p.total, paid: sum('paidDays'), lop: sum('lopDays') };
  }

  /** Employee can cancel a request that is still waiting. */
  @Kind('employee') @Delete('requests/:id')
  async cancel(@User() u: Principal, @Param('id') id: string) {
    const r = await this.prisma.leaveRequest.findFirst({ where: { id, employeeId: u.id } });
    if (!r) throw new NotFoundException();
    if (r.status === 'PENDING') { await this.prisma.leaveRequest.deleteMany({ where: { employeeId: u.id, status: 'PENDING', ...(r.groupId ? { groupId: r.groupId } : { id }) } }); return { ok: true }; }
    // An approved leave can be cancelled by the employee while none of its days has passed.
    if (r.status !== 'APPROVED') throw new BadRequestException('This request can not be cancelled');
    if (requestDates(r)[0] <= new Date().toISOString().slice(0, 10)) throw new BadRequestException('This leave has started. Ask your admin to cancel it.');
    return this.cancelApproved(r.id, `employee:${u.id}`);
  }

  /** Admin: cancel an approved (or waiting) request; approved days are given back to the balance. */
  @Kind('admin') @Post('requests/:id/cancel')
  async adminCancel(@User() u: Principal, @Param('id') id: string, @Body() b: { note?: string }) {
    const r = await this.prisma.leaveRequest.findUnique({ where: { id } });
    if (!r) throw new NotFoundException();
    await this.scoped(u, r.employeeId);
    if (!['APPROVED', 'PENDING'].includes(r.status)) throw new BadRequestException('Only approved or waiting requests can be cancelled');
    const out = await this.cancelApproved(id, `admin:${u.id}`, b?.note);
    await audit(this.prisma, u, 'leave.cancel', id, b);
    return out;
  }

  private async cancelApproved(id: string, by: string, note?: string) {
    const r = await this.prisma.leaveRequest.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: by, adminNote: note?.slice(0, 500) || undefined } });
    await this.undoDays([r]);
    await this.notify.toEmployee(r.employeeId, 'leave_cancelled', 'Leave cancelled', `Your ${kindLabel(r.kind)} for ${requestDates(r).join(', ')} was cancelled${by.startsWith('admin') ? ' by your admin' : ''}. ${r.kind === 'WFH' ? '' : 'The days are back in your balance.'}${note ? ` Note: ${note}` : ''}`);
    return r;
  }

  /** Days already marked as leave (without check-in) are no longer leave: past days follow the normal absence rule. */
  private async undoDays(rows: any[]) {
    const today = new Date().toISOString().slice(0, 10);
    for (const r of rows) for (const d of requestDates(r)) {
      if (r.half) { await this.att.applyLeave(r.employeeId, dateOnly(d)); continue; }
      const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: r.employeeId, date: dateOnly(d) } } });
      if (rec?.checkIn) { await this.att.applyLeave(r.employeeId, dateOnly(d)); continue; } // worked that day: counted as a normal day again
      if (!rec || !['LEAVE', 'WFH'].includes(rec.status)) continue;
      if (d >= today) await this.prisma.attendanceRecord.delete({ where: { id: rec.id } });
      else await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data: { status: 'ABSENT', leaveDeduct: await this.leave.absenceDeduct(r.employeeId, dateOnly(d)) } });
    }
  }

  /** Approved: the records of these days follow the leave. */
  private async applyDays(r: { employeeId: string; kind: string; half?: string | null }, days: string[], lop: string[]) {
    for (const d of days) {
      const date = dateOnly(d), away = { employeeId: r.employeeId, date, checkIn: null };
      if (r.half) { await this.att.applyLeave(r.employeeId, date); continue; } // they still work the rest of the day
      if (r.kind === 'WFH') { await this.prisma.attendanceRecord.updateMany({ where: { ...away, status: 'ABSENT' }, data: { status: 'WFH', leaveDeduct: null } }); continue; }
      await this.prisma.attendanceRecord.updateMany({ where: { ...away, status: { in: ['ABSENT', 'LEAVE'] } }, data: { status: 'LEAVE', leaveDeduct: lop.includes(d) ? 'LOP' : null } });
      await this.att.applyLeave(r.employeeId, date); // already worked that day
    }
  }

  /** Admin: add (+) or take (-) leave days, with a reason. Counts in the given month of the year. */
  @Kind('admin') @Post('adjustments/:employeeId')
  async adjust(@User() u: Principal, @Param('employeeId') id: string, @Body() b: { days: number; reason: string; year?: number; month?: number }) {
    await this.scoped(u, id);
    const days = Number(b?.days), reason = typeof b?.reason === 'string' ? b.reason.trim() : '';
    if (!Number.isFinite(days) || days === 0 || Math.abs(days) > 366) throw new BadRequestException('Enter the days to add or take (e.g. 2 or -1)');
    if (reason.length < 3) throw new BadRequestException('A reason is required');
    const now = new Date();
    const year = b.year ? +b.year : now.getUTCFullYear(), month = b.month ? +b.month : now.getUTCMonth() + 1;
    if (!(month >= 1 && month <= 12)) throw new BadRequestException('Invalid month');
    const a = await this.prisma.leaveAdjustment.create({ data: { employeeId: id, year, month, days: Math.round(days * 100) / 100, reason: reason.slice(0, 300), byAdminId: u.id } });
    await audit(this.prisma, u, 'leave.adjust', id, a);
    await this.notify.toEmployee(id, 'leave_adjusted', 'Leave balance changed', `${days > 0 ? `${days} day(s) added to` : `${-days} day(s) taken from`} your leave. Reason: ${reason}`);
    return a;
  }

  /**
   * Set an employee's balance as it is now: leave taken so far this year and leave remaining. Saved as
   * adjustments in the current month, so from here monthly credits add and approved leave / absences deduct.
   */
  @Kind('admin') @Post('set-balance/:employeeId')
  async setBalance(@User() u: Principal, @Param('employeeId') id: string, @Body() b: { remaining: number; taken?: number | null; reason?: string }) {
    await this.scoped(u, id);
    const remaining = Number(b?.remaining), taken = b?.taken == null || (b.taken as any) === '' ? null : Number(b.taken);
    if (!Number.isFinite(remaining) || remaining < -366 || remaining > 366) throw new BadRequestException('Enter the remaining days');
    if (taken != null && (!Number.isFinite(taken) || taken < 0 || taken > 366)) throw new BadRequestException('Enter the days taken');
    const reason = (typeof b?.reason === 'string' && b.reason.trim()) || 'Balance set by admin';
    const now = new Date(), year = now.getUTCFullYear(), month = now.getUTCMonth() + 1;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    let s = await this.leave.summary(id, year);
    if (taken != null && Math.abs(taken - s.used) > 0.004)
      await this.prisma.leaveAdjustment.create({ data: { employeeId: id, year, month, kind: 'TAKEN', days: r2(taken - s.used), reason: `${reason} (taken so far ${taken})`, byAdminId: u.id } });
    s = await this.leave.summary(id, year);
    if (Math.abs(remaining - s.balance) > 0.004)
      await this.prisma.leaveAdjustment.create({ data: { employeeId: id, year, month, kind: 'ADJUST', days: r2(remaining - s.balance), reason: `${reason} (remaining ${remaining})`, byAdminId: u.id } });
    s = await this.leave.summary(id, year);
    await audit(this.prisma, u, 'leave.set_balance', id, { remaining, taken, reason });
    await this.notify.toEmployee(id, 'leave_adjusted', 'Leave balance set', `Your leave this year: ${s.used} taken, ${s.remainingYear} remaining. ${reason}`);
    return { used: s.used, remainingYear: s.remainingYear, remainingThisMonth: s.remainingThisMonth, entitled: s.entitled };
  }

  @Kind('admin') @Get('adjustments/:employeeId')
  async adjustments(@User() u: Principal, @Param('employeeId') id: string, @Query('year') year?: string) {
    await this.scoped(u, id);
    return this.prisma.leaveAdjustment.findMany({ where: { employeeId: id, year: +(year || new Date().getUTCFullYear()) }, orderBy: { createdAt: 'desc' } });
  }

  /** Edit an admin change (days, month, reason). The old values are kept in the audit log. */
  @Kind('admin') @Patch('adjustments/:adjId')
  async editAdjustment(@User() u: Principal, @Param('adjId') adjId: string, @Body() b: { days?: number; reason?: string; month?: number }) {
    const a = await this.prisma.leaveAdjustment.findUnique({ where: { id: adjId } });
    if (!a) throw new NotFoundException();
    await this.scoped(u, a.employeeId);
    const data: any = {};
    if (b.days !== undefined) { const d = Number(b.days); if (!Number.isFinite(d) || d === 0 || Math.abs(d) > 366) throw new BadRequestException('Enter the days (e.g. 2 or -1)'); data.days = Math.round(d * 100) / 100; }
    if (b.reason !== undefined) { const r = String(b.reason).trim(); if (r.length < 3) throw new BadRequestException('A reason is required'); data.reason = r.slice(0, 300); }
    if (b.month !== undefined) { const m = +b.month; if (!(m >= 1 && m <= 12)) throw new BadRequestException('Invalid month'); data.month = m; }
    const upd = await this.prisma.leaveAdjustment.update({ where: { id: adjId }, data });
    await audit(this.prisma, u, 'leave.adjust_edit', a.employeeId, { before: a, after: upd });
    return upd;
  }

  @Kind('admin') @Delete('adjustments/:adjId')
  async removeAdjustment(@User() u: Principal, @Param('adjId') adjId: string) {
    const a = await this.prisma.leaveAdjustment.findUnique({ where: { id: adjId } });
    if (!a) throw new NotFoundException();
    await this.scoped(u, a.employeeId);
    await this.prisma.leaveAdjustment.delete({ where: { id: adjId } });
    await audit(this.prisma, u, 'leave.adjust_remove', a.employeeId, a);
    return { ok: true };
  }

  /** Line-by-line leave ledger with running balance. */
  @Kind('admin') @Get('ledger/:employeeId')
  async ledgerFor(@User() u: Principal, @Param('employeeId') id: string, @Query('year') year?: string) {
    await this.scoped(u, id);
    return this.leave.ledger(id, +(year || new Date().getUTCFullYear()));
  }
  @Kind('employee') @Get('ledger')
  myLedger(@User() u: Principal, @Query('year') year?: string) { return this.leave.ledger(u.id, +(year || new Date().getUTCFullYear())); }

  /** Leave report for every employee: a month (1..12) or the whole year (month 0 / missing). */
  @Kind('admin') @Get('report')
  async report(@User() u: Principal, @Query('year') year?: string, @Query('month') month?: string) {
    const emps = await this.prisma.employee.findMany({ where: { ...employeeScope(u) }, select: { id: true, name: true, employeeCode: true, department: { select: { name: true } } }, orderBy: { name: 'asc' } });
    const rows = await this.leave.report(emps.map(e => e.id), +(year || new Date().getUTCFullYear()), +(month || 0));
    return rows.map((r, i) => ({ ...r, name: emps[i].name, employeeCode: emps[i].employeeCode, department: emps[i].department?.name || null }));
  }

  /**
   * Approve LEAVE: the paid / loss-of-pay split is worked out again with today's balance.
   * Approve EXTRA: `extraPaid` true = paid on top of the balance, false = loss of pay.
   * Approve WFH: those days count as work from home. Absent days on approved dates are corrected.
   */
  @Kind('admin') @Patch('requests/:id')
  async decide(@User() u: Principal, @Param('id') id: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; note?: string; extraPaid?: boolean }, one = false): Promise<any> {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const cur = await this.prisma.leaveRequest.findUnique({ where: { id }, include: { employee: true, leaveType: true } });
    if (!cur || !(await this.prisma.employee.findFirst({ where: { id: cur.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    if (cur.status !== 'PENDING') throw new BadRequestException('This request was already decided');
    // Dates with different parts asked for together are answered together.
    if (cur.groupId && !one) {
      const rows = await this.prisma.leaveRequest.findMany({ where: { groupId: cur.groupId, status: 'PENDING' }, orderBy: { fromDate: 'asc' } });
      let last: any; for (const x of rows) last = await this.decide(u, x.id, b, true);
      return last;
    }
    const note = typeof b.note === 'string' && b.note.trim() ? b.note.trim().slice(0, 500) : null;
    let data: any = { status: b.status, decidedBy: u.id, decidedAt: new Date(), adminNote: note };
    let paid: string[] = [], lop: string[] = [];
    const days = await this.leave.workingDays(cur.employeeId, requestDates(cur));
    if (b.status === 'APPROVED') {
      if (cur.kind === 'LEAVE') ({ paid, lop } = await this.leave.split(cur.employeeId, requestDates(cur), id, dayWeight(cur)));
      else if (cur.kind === 'EXTRA') {
        if (typeof b.extraPaid !== 'boolean') throw new BadRequestException('Choose paid or loss of pay');
        if (b.extraPaid) paid = days; else lop = days;
        data.extraPaid = b.extraPaid;
      }
      data = { ...data, paidDays: r2(paid.length * dayWeight(cur)), lopDays: r2(lop.length * dayWeight(cur)), lopDates: lop.map(dateOnly) };
    }
    const r = await this.prisma.leaveRequest.update({ where: { id }, data });
    if (b.status === 'APPROVED') await this.applyDays(cur, days, lop);
    const what = kindLabel(cur.kind, cur.leaveType?.name);
    const detail = b.status !== 'APPROVED' ? '' : cur.kind === 'WFH' ? '' : cur.kind === 'EXTRA' ? (b.extraPaid ? ': paid' : ': loss of pay') : lop.length ? `: ${r2(paid.length * dayWeight(cur))} paid, ${r2(lop.length * dayWeight(cur))} loss of pay` : '';
    await this.notify.toEmployee(r.employeeId, `${cur.kind === 'WFH' ? 'wfh' : 'leave'}_${b.status.toLowerCase()}`, `${what[0].toUpperCase()}${what.slice(1)} ${b.status.toLowerCase()}`,
      `Your ${what} request for ${days.join(', ')}${cur.half ? ` (${partName(cur)})` : ''} was ${b.status.toLowerCase()}${detail}.${note ? ` Note: ${note}` : ''}`);
    await audit(this.prisma, u, 'leave.decide', id, b);
    return r;
  }

  @Get('holidays') holidays(@Query('year') year?: string) {
    const y = +(year || new Date().getFullYear());
    return this.prisma.holiday.findMany({ where: { date: { gte: new Date(Date.UTC(y, 0, 1)), lte: new Date(Date.UTC(y, 11, 31)) } }, orderBy: { date: 'asc' } });
  }
  /** India's official holidays for a year, marked when already a company holiday. */
  @Kind('admin') @Get('holidays/official')
  async official(@Query('year') year?: string) {
    const y = String(+(year || new Date().getUTCFullYear()));
    const [list, mine] = await Promise.all([officialHolidays(), this.prisma.holiday.findMany({ where: { date: { gte: new Date(Date.UTC(+y, 0, 1)), lte: new Date(Date.UTC(+y, 11, 31)) } } })]);
    const taken = new Set(mine.map(h => h.date.toISOString().slice(0, 10)));
    return list.filter(h => h.date.startsWith(y)).map(h => ({ ...h, added: taken.has(h.date) }));
  }
  /** Add many holidays at once (picked from the official list or several dates). Dates already set are skipped. */
  @Kind('admin') @Post('holidays/bulk')
  async addHolidays(@Body() b: { items: { name: string; date: string; emoji?: string; effect?: string }[] }) {
    const items = (Array.isArray(b?.items) ? b.items : []).filter(i => i && String(i.name || '').trim() && /^\d{4}-\d{2}-\d{2}$/.test(String(i.date)));
    if (!items.length) throw new BadRequestException('Choose at least one holiday');
    const r = await this.prisma.holiday.createMany({ data: items.slice(0, 100).map(i => ({ name: String(i.name).trim().slice(0, 120), date: dateOnly(i.date), ...greetingLook(i) })), skipDuplicates: true });
    return { added: r.count, skipped: items.length - r.count };
  }
  @Kind('admin') @Post('holidays') addHoliday(@Body() b: { name: string; date: string; emoji?: string; effect?: string }) { return this.prisma.holiday.create({ data: { name: b.name, date: dateOnly(b.date), ...greetingLook(b) } }); }
  @Kind('admin') @Patch('holidays/:id') editHoliday(@Body() b: { name?: string; date?: string; emoji?: string; effect?: string }, @Param('id') id: string) {
    return this.prisma.holiday.update({ where: { id }, data: { ...(b.name ? { name: b.name } : {}), ...(b.date ? { date: dateOnly(b.date) } : {}), ...greetingLook(b) } });
  }
  @Kind('admin') @Delete('holidays/:id') delHoliday(@Param('id') id: string) { return this.prisma.holiday.delete({ where: { id } }); }
}
