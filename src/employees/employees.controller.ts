import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, NotFoundException, Param, Patch, Put, Post, Query } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { randomInt } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { audit } from '../common/audit';
import { LeaveService } from '../leave/leave.service';
/** Joining date ("YYYY-MM-DD"): attendance, absence and leave count from this day. Kept as noon in India. */
const joined = (b: any) => {
  if (b?.joinedOn == null || b.joinedOn === '') return {};
  const d = new Date(`${b.joinedOn}T12:00:00+05:30`);
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(b.joinedOn) || isNaN(+d) || +d > Date.now() + 366 * 864e5) throw new BadRequestException('Choose the joining date');
  return { joinedAt: d };
};
/** Birthday ("YYYY-MM-DD", or empty to remove it): greeting in the app on that day. */
const born = (b: any) => {
  if (b?.birthDate === undefined) return {};
  if (b.birthDate === null || b.birthDate === '') return { birthDate: null };
  if (!/^(19|20)\d{2}-\d{2}-\d{2}$/.test(b.birthDate)) throw new BadRequestException('Choose the date of birth');
  return { birthDate: new Date(b.birthDate + 'T00:00:00Z') };
};
import { cleanRules, lateBalance, leavePart, loadRules, overtimeOf } from '../attendance/rules';
import { Prisma } from '@prisma/client';
import { DevicesService } from '../devices/devices.service';

function tempPassword() {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnpqrstuvwxyz', '23456789', '@#$%'];
  const all = sets.join('');
  const chars = sets.map(s => s[randomInt(s.length)]);
  while (chars.length < 10) chars.push(all[randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

@Kind('admin') @Controller('employees')
export class EmployeesController {
  constructor(private prisma: PrismaService, private devices: DevicesService, private leave: LeaveService) {}

  @Get()
  list(@User() u: Principal, @Query() q: { search?: string; departmentId?: string; officeId?: string; active?: string; sort?: string }) {
    const where: any = { ...employeeScope(u) };
    if (q.search) where.OR = [{ name: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }, { email: { contains: q.search, mode: 'insensitive' } }];
    if (q.departmentId) where.departmentId = q.departmentId;
    if (q.officeId) where.officeId = q.officeId;
    if (q.active) where.active = q.active === 'true';
    const [field, dir] = (q.sort || 'createdAt:desc').split(':');
    return this.prisma.employee.findMany({ where, orderBy: { [field]: dir === 'asc' ? 'asc' : 'desc' }, include: { department: true, office: { select: { id: true, name: true } }, shift: { select: { id: true, name: true } }, devices: { where: { active: true }, select: { model: true, os: true, platform: true, lastSeen: true } }, adminAccount: { select: { id: true, active: true, role: true, customRole: { select: { name: true } } } } } });
  }

  /** Employee dashboard: attendance counts for a month or whole year, with leave and loss of pay from the leave engine. */
  /** Attendance rules of one employee: shift / company values, their own overrides, and the result. */
  @Get(':id/rules')
  async rules(@User() u: Principal, @Param('id') id: string) {
    await this.get(u, id);
    const { rules, base, override } = await loadRules(this.prisma, id);
    return { base, override, effective: rules };
  }

  /** Sets this employee's own rules. Keys left out use the shift / company value; an empty body resets them. */
  @Put(':id/rules')
  async saveRules(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    await this.get(u, id);
    const o = cleanRules(b);
    await this.prisma.employee.update({ where: { id }, data: { attendanceRules: Object.keys(o).length ? (o as any) : Prisma.DbNull } });
    await audit(this.prisma, u, 'employee.rules', id, o);
    return this.rules(u, id);
  }

  @Get(':id/summary')
  async summary(@User() u: Principal, @Param('id') id: string, @Query('year') y?: string, @Query('month') m?: string) {
    const e = await this.get(u, id);
    const year = +(y || new Date().getUTCFullYear()), month = m ? +m : 0;
    const from = new Date(Date.UTC(year, month ? month - 1 : 0, 1)), to = new Date(Date.UTC(year, month || 12, 1));
    const [records, leave, pending] = await Promise.all([
      this.prisma.attendanceRecord.findMany({ where: { employeeId: id, date: { gte: from, lt: to } }, orderBy: { date: 'desc' } }),
      this.leave.summary(id, year),
      this.prisma.leaveRequest.count({ where: { employeeId: id, status: 'PENDING', fromDate: { lt: to }, toDate: { gte: from } } }),
    ]);
    const c: Record<string, number> = { PRESENT: 0, LATE: 0, ABSENT: 0, HALF_DAY: 0, LEAVE: 0, HOLIDAY: 0, WORKING: 0, WFH: 0 };
    const { rules } = await loadRules(this.prisma, id);
    let lateMadeUp = 0, lateRemaining = 0;
    let work = 0, late = 0, ot = 0, extra = 0, visit = 0, absentLop = 0, absentLeave = 0, brk = 0, extraBreak = 0, exits = 0, exitMin = 0, wfh = 0, short = 0;
    for (const r of records) {
      c[r.status]++; work += r.workMinutes; ot += overtimeOf(r, rules).counted; extra += r.extraMinutes; visit += r.visitMinutes;
      brk += r.breakMinutes; extraBreak += r.extraBreakMinutes; exits += r.exitCount; exitMin += r.exitMinutes;
      const l = lateBalance(r, rules); late += l.late; lateMadeUp += l.madeUp; lateRemaining += l.remaining;
      if (r.wfh || r.status === 'WFH') wfh++; if (r.shortHours) short++;
      if (r.status === 'ABSENT') { const w = 1 - leavePart(r); if (r.leaveDeduct === 'LEAVE') absentLeave += w; else absentLop += w; }
    }
    const pick = (t: any) => month ? t.months[month - 1] : null;
    const leaveUsed = leave.types.reduce((a: number, t: any) => a + (month ? pick(t).used : t.used), 0);
    const leaveLop = leave.types.reduce((a: number, t: any) => a + (month ? pick(t).lop : t.lop), 0);
    return {
      employee: e, year, month,
      counts: { present: c.PRESENT + c.LATE + c.HALF_DAY + c.WFH + c.WORKING, late: c.LATE, absent: c.ABSENT, halfDay: c.HALF_DAY, leave: c.LEAVE, holiday: c.HOLIDAY, open: c.WORKING, wfh, shortHours: short },
      minutes: { work, late, lateMadeUp, lateRemaining, overtime: ot, extra, visit, break: brk, extraBreak, exits: exitMin },
      exits,
      wfh: leave.wfh,
      lop: { total: leaveLop + absentLop, fromLeave: leaveLop, fromAbsent: absentLop },
      leave: {
        used: leaveUsed, pending, absentUsedLeave: absentLeave,
        yearly: leave.totalYearly, usedYear: leave.totalUsed,
        types: leave.types.map((t: any) => ({ id: t.id, name: t.name, yearly: t.yearly, used: month ? pick(t).used : t.used, lop: month ? pick(t).lop : t.lop,
          remaining: month ? pick(t).remaining : t.remainingYear, remainingYear: t.remainingYear })),
      },
      records: records.map(r => ({ ...r, overtimeMin: overtimeOf(r, rules).counted, lateRemaining: lateBalance(r, rules).remaining })),
    };
  }

  @Get(':id')
  async get(@User() u: Principal, @Param('id') id: string) {
    const e = await this.prisma.employee.findFirst({ where: { id, ...employeeScope(u) }, include: { department: true, office: true, shift: true, credential: { select: { mustChangePassword: true } } } });
    if (!e) throw new NotFoundException();
    return e;
  }

  @Post()
  async create(@User() u: Principal, @Body() b: any) {
    const last = await this.prisma.employee.findFirst({ orderBy: { employeeCode: 'desc' }, where: { employeeCode: { startsWith: 'RVA' } } });
    const next = last ? parseInt(last.employeeCode.slice(3), 10) + 1 : 1;
    const employeeCode = 'RVA' + String(next).padStart(4, '0');
    const password = tempPassword();
    const e = await this.prisma.employee.create({
      data: {
        employeeCode, name: b.name, email: b.email, phone: b.phone, designation: b.designation,
        departmentId: b.departmentId || null, officeId: b.officeId || null, shiftId: b.shiftId || null, ...joined(b), ...born(b),
        credential: { create: { passwordHash: await bcrypt.hash(password, 12), mustChangePassword: true } },
      },
    });
    await audit(this.prisma, u, 'employee.create', e.id, { employeeCode });
    // Temporary password is returned once and never stored in plain text.
    return { employee: e, credentials: { employeeId: employeeCode, temporaryPassword: password } };
  }

  /**
   * Attendance role for several employees: OFFICE (office area or office WiFi needed) or ANYWHERE
   * (no location needed; reminded to check in at shift start and to check out at shift end).
   */
  private superOnly(u: Principal) { if (u.kind !== 'admin' || u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Only a super admin can give admin access'); }

  /** The employee's admin-site login (role, logged-in devices) and the roles that can be given. */
  @Get(':id/admin-access')
  async adminAccess(@User() u: Principal, @Param('id') id: string) {
    this.superOnly(u);
    await this.get(u, id);
    const [admin, roles] = await Promise.all([
      this.prisma.admin.findUnique({ where: { employeeId: id }, select: { id: true, email: true, active: true, role: true, customRoleId: true, customRole: { select: { name: true } }, createdAt: true,
        sessions: { where: { endedAt: null, expiresAt: { gt: new Date() } }, orderBy: { lastSeen: 'desc' }, select: { id: true, device: true, ip: true, createdAt: true, lastSeen: true } } } }),
      this.prisma.customRole.findMany({ orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    ]);
    const lastLogin = admin ? await this.prisma.adminSession.findFirst({ where: { adminId: admin.id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true, device: true } }) : null;
    return { admin, lastLogin, roles };
  }

  /**
   * Gives, changes or removes the employee's admin-site access. access: 'NONE' | 'ADMIN' | 'HR' | a custom role id.
   * First time (or resetPassword): a login with the employee's email and a temporary password, shown once.
   */
  @Put(':id/admin-access')
  async setAdminAccess(@User() u: Principal, @Param('id') id: string, @Body() b: { access: string; resetPassword?: boolean }) {
    this.superOnly(u);
    const e = await this.get(u, id);
    const cur = await this.prisma.admin.findUnique({ where: { employeeId: id } });
    if (b.access === 'NONE') {
      if (cur) {
        await this.prisma.admin.update({ where: { id: cur.id }, data: { active: false } });
        await this.prisma.adminSession.updateMany({ where: { adminId: cur.id, endedAt: null }, data: { endedAt: new Date(), endReason: 'Admin access removed' } });
      }
      await audit(this.prisma, u, 'employee.admin_access', id, { access: 'NONE' });
      return { ok: true };
    }
    const custom = !['ADMIN', 'HR'].includes(b.access) ? await this.prisma.customRole.findUnique({ where: { id: b.access } }) : null;
    if (!['ADMIN', 'HR'].includes(b.access) && !custom) throw new BadRequestException('Unknown role');
    const roleData = { role: (custom ? 'ADMIN' : b.access) as any, customRoleId: custom?.id ?? null, active: true, name: e.name };
    let password: string | undefined;
    let admin = cur;
    if (!admin) {
      const email = (e.email || '').trim().toLowerCase();
      if (!email) throw new BadRequestException('Add an email to this employee first; it is their admin login');
      const other = await this.prisma.admin.findUnique({ where: { email } });
      if (other?.employeeId && other.employeeId !== id) throw new BadRequestException('This email is already used by another admin login');
      if (other?.role === 'SUPER_ADMIN') throw new BadRequestException('This email belongs to a super admin');
      password = tempPassword();
      admin = other
        ? await this.prisma.admin.update({ where: { id: other.id }, data: { ...roleData, employeeId: id, passwordHash: await bcrypt.hash(password, 12) } })
        : await this.prisma.admin.create({ data: { ...roleData, email, employeeId: id, passwordHash: await bcrypt.hash(password, 12) } });
    } else {
      if (b.resetPassword) password = tempPassword();
      admin = await this.prisma.admin.update({ where: { id: admin.id }, data: { ...roleData, ...(password ? { passwordHash: await bcrypt.hash(password, 12) } : {}) } });
      if (password) await this.prisma.adminSession.updateMany({ where: { adminId: admin.id, endedAt: null }, data: { endedAt: new Date(), endReason: 'Password reset' } });
    }
    await audit(this.prisma, u, 'employee.admin_access', id, { access: b.access, resetPassword: !!b.resetPassword });
    return { ok: true, email: admin.email, role: custom?.name || b.access, temporaryPassword: password };
  }

  @Post('bulk-role')
  async bulkRole(@User() u: Principal, @Body() b: { ids: string[]; role: 'OFFICE' | 'ANYWHERE' }) {
    if (!Array.isArray(b?.ids) || !b.ids.length || !['OFFICE', 'ANYWHERE'].includes(b.role)) throw new BadRequestException('Choose employees and a role');
    const r = await this.prisma.employee.updateMany({ where: { id: { in: b.ids.slice(0, 500) }, ...employeeScope(u) }, data: { anywhereAccess: b.role === 'ANYWHERE' } });
    await audit(this.prisma, u, 'employee.bulk_role', undefined, b);
    return { updated: r.count };
  }

  @Patch(':id')
  async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    const old = await this.get(u, id);
    const allowed = ['name', 'email', 'phone', 'designation', 'departmentId', 'officeId', 'shiftId', 'active', 'photoUrl', 'anywhereAccess'];
    const data = { ...Object.fromEntries(Object.entries(b).filter(([k]) => allowed.includes(k))), ...joined(b), ...born(b) };
    const e = await this.prisma.employee.update({ where: { id }, data });
    // Joining date moved later: absences the system wrote for the days before it were never absences.
    if ((data as any).joinedAt && +e.joinedAt > +old.joinedAt) await this.prisma.attendanceRecord.deleteMany({ where: { employeeId: id, date: { lt: new Date(b.joinedOn + 'T00:00:00Z') }, status: 'ABSENT', checkIn: null, workMinutes: 0, statusOverride: null, adminCreated: false } });
    if (b.active === false) await this.devices.logoutAll(id, 'ADMIN_LOGOUT', { note: 'Employee deactivated', byAdminId: u.id });
    await audit(this.prisma, u, 'employee.update', id, data);
    return e;
  }

  /** Permanently deletes the employee with all attendance, selfies, leave and notifications. */
  @Delete(':id')
  async remove(@User() u: Principal, @Param('id') id: string) {
    const e = await this.get(u, id);
    const photos = await this.prisma.attendancePhoto.findMany({ where: { event: { employeeId: id } } });
    await this.prisma.employee.delete({ where: { id } });
    const fs = await import('fs'); const path = await import('path'); const { UPLOAD_DIR } = await import('../attendance/attendance.service');
    for (const p of photos) await fs.promises.unlink(path.join(UPLOAD_DIR, p.path)).catch(() => {});
    await audit(this.prisma, u, 'employee.delete', id, { employeeCode: e.employeeCode, name: e.name });
    return { ok: true };
  }

  @Post(':id/reset-password')
  async reset(@User() u: Principal, @Param('id') id: string) {
    const e = await this.get(u, id);
    const password = tempPassword();
    await this.prisma.employeeCredential.update({ where: { employeeId: id }, data: { passwordHash: await bcrypt.hash(password, 12), mustChangePassword: true } });
    await this.devices.logoutAll(id, 'ADMIN_LOGOUT', { note: 'Password reset', byAdminId: u.id });
    await audit(this.prisma, u, 'employee.reset_password', id);
    return { employeeId: e.employeeCode, temporaryPassword: password };
  }
}

@Kind('admin') @Controller('departments')
export class DepartmentsController {
  constructor(private prisma: PrismaService, private leave: LeaveService) {}
  @Get() list() { return this.prisma.department.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { employees: true } } } }); }
  @Post() create(@Body() b: { name: string }) { return this.prisma.department.create({ data: { name: b.name } }); }
  @Patch(':id') update(@Param('id') id: string, @Body() b: { name: string }) { return this.prisma.department.update({ where: { id }, data: { name: b.name } }); }
  @Delete(':id') async remove(@Param('id') id: string) {
    await this.prisma.employee.updateMany({ where: { departmentId: id }, data: { departmentId: null } });
    return this.prisma.department.delete({ where: { id } });
  }
}
