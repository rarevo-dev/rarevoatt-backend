import { Body, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { randomInt } from 'crypto';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { audit } from '../common/audit';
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
  constructor(private prisma: PrismaService, private devices: DevicesService) {}

  @Get()
  list(@User() u: Principal, @Query() q: { search?: string; departmentId?: string; officeId?: string; active?: string; sort?: string }) {
    const where: any = { ...employeeScope(u) };
    if (q.search) where.OR = [{ name: { contains: q.search, mode: 'insensitive' } }, { employeeCode: { contains: q.search, mode: 'insensitive' } }, { email: { contains: q.search, mode: 'insensitive' } }];
    if (q.departmentId) where.departmentId = q.departmentId;
    if (q.officeId) where.officeId = q.officeId;
    if (q.active) where.active = q.active === 'true';
    const [field, dir] = (q.sort || 'createdAt:desc').split(':');
    return this.prisma.employee.findMany({ where, orderBy: { [field]: dir === 'asc' ? 'asc' : 'desc' }, include: { department: true, office: { select: { id: true, name: true } }, shift: { select: { id: true, name: true } }, devices: { where: { active: true }, select: { model: true, os: true, platform: true, lastSeen: true } } } });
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
        departmentId: b.departmentId || null, officeId: b.officeId || null, shiftId: b.shiftId || null,
        credential: { create: { passwordHash: await bcrypt.hash(password, 12), mustChangePassword: true } },
      },
    });
    await audit(this.prisma, u, 'employee.create', e.id, { employeeCode });
    // Temporary password is returned once and never stored in plain text.
    return { employee: e, credentials: { employeeId: employeeCode, temporaryPassword: password } };
  }

  @Patch(':id')
  async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    await this.get(u, id);
    const allowed = ['name', 'email', 'phone', 'designation', 'departmentId', 'officeId', 'shiftId', 'active', 'photoUrl'];
    const data = Object.fromEntries(Object.entries(b).filter(([k]) => allowed.includes(k)));
    const e = await this.prisma.employee.update({ where: { id }, data });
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
  constructor(private prisma: PrismaService) {}
  @Get() list() { return this.prisma.department.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { employees: true } } } }); }
  @Post() create(@Body() b: { name: string }) { return this.prisma.department.create({ data: { name: b.name } }); }
  @Patch(':id') update(@Param('id') id: string, @Body() b: { name: string }) { return this.prisma.department.update({ where: { id }, data: { name: b.name } }); }
  @Delete(':id') async remove(@Param('id') id: string) {
    await this.prisma.employee.updateMany({ where: { departmentId: id }, data: { departmentId: null } });
    return this.prisma.department.delete({ where: { id } });
  }
}
