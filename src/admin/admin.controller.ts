import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ALL_PERMS, SECTIONS } from '../common/permissions';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User } from '../common/auth.guard';
import { audit } from '../common/audit';

@Kind('admin') @Controller('admin')
export class AdminController {
  constructor(private prisma: PrismaService) {}
  private superOnly(u: Principal) { if (u.kind !== 'admin' || u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Super admin only'); }

  @Get('accounts')
  accounts(@User() u: Principal) { this.superOnly(u); return this.prisma.admin.findMany({ select: { id: true, name: true, email: true, role: true, active: true, createdAt: true, customRoleId: true, customRole: { select: { name: true } }, offices: { select: { id: true, name: true } },
    sessions: { where: { endedAt: null, expiresAt: { gt: new Date() } }, select: { id: true, lastSeen: true } } } }); }

  @Post('accounts')
  async create(@User() u: Principal, @Body() b: { name: string; email: string; password: string; role: any; officeIds?: string[]; customRoleId?: string | null }) {
    this.superOnly(u);
    const a = await this.prisma.admin.create({ data: { name: b.name, email: b.email.toLowerCase(), role: b.role || 'ADMIN', customRoleId: b.role === 'SUPER_ADMIN' ? null : b.customRoleId || null, passwordHash: await bcrypt.hash(b.password, 12), offices: { connect: (b.officeIds || []).map(id => ({ id })) } } });
    await audit(this.prisma, u, 'admin.create', a.id);
    return { id: a.id };
  }

  @Patch('accounts/:id')
  async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    this.superOnly(u);
    if (id === u.id && (b.active === false || (b.role && b.role !== 'SUPER_ADMIN'))) throw new BadRequestException('You cannot disable or demote your own account');
    const data: any = { name: b.name, role: b.role, active: b.active };
    if (b.email) data.email = String(b.email).toLowerCase();
    if (b.customRoleId !== undefined) data.customRoleId = b.role === 'SUPER_ADMIN' ? null : b.customRoleId || null;
    if (b.password) data.passwordHash = await bcrypt.hash(b.password, 12);
    // A new password or disabling signs the admin out everywhere (except this browser when it is your own account).
    if (b.password || b.active === false) await this.prisma.adminSession.updateMany({ where: { adminId: id, endedAt: null, ...(id === u.id ? { id: { not: (u as any).sid } } : {}) }, data: { endedAt: new Date(), endReason: b.password ? 'Password changed' : 'Account disabled' } });
    if (b.officeIds) data.offices = { set: b.officeIds.map((x: string) => ({ id: x })) };
    await this.prisma.admin.update({ where: { id }, data });
    await audit(this.prisma, u, 'admin.update', id, { ...b, password: b.password ? '***' : undefined });
    return { ok: true };
  }

  @Delete('accounts/:id')
  async removeAdmin(@User() u: Principal, @Param('id') id: string) {
    this.superOnly(u);
    if (id === u.id) throw new BadRequestException('You cannot delete your own account');
    await this.prisma.auditLog.updateMany({ where: { adminId: id }, data: { adminId: null } });
    await this.prisma.admin.delete({ where: { id } });
    await audit(this.prisma, u, 'admin.delete', id);
    return { ok: true };
  }

  // ---- Custom roles
  @Get('roles')
  async roles(@User() u: Principal) {
    this.superOnly(u);
    return { sections: SECTIONS, roles: await this.prisma.customRole.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { admins: true } } } }) };
  }
  private roleData(b: any) {
    if (!b.name?.trim()) throw new BadRequestException('Role name is required');
    return { name: b.name.trim().slice(0, 60), description: b.description?.slice(0, 300) || null, permissions: (b.permissions || []).filter((p: string) => ALL_PERMS.includes(p)) };
  }
  @Post('roles') async createRole(@User() u: Principal, @Body() b: any) { this.superOnly(u); const r = await this.prisma.customRole.create({ data: this.roleData(b) }); await audit(this.prisma, u, 'role.create', r.id, b); return r; }
  @Patch('roles/:id') async updateRole(@User() u: Principal, @Param('id') id: string, @Body() b: any) { this.superOnly(u); const r = await this.prisma.customRole.update({ where: { id }, data: this.roleData(b) }); await audit(this.prisma, u, 'role.update', id, b); return r; }
  @Delete('roles/:id') async deleteRole(@User() u: Principal, @Param('id') id: string) { this.superOnly(u); await this.prisma.customRole.delete({ where: { id } }); await audit(this.prisma, u, 'role.delete', id); return { ok: true }; }

  // ---- Admin logins (all admins)
  @Get('sessions')
  async sessions(@User() u: Principal, @Query('adminId') adminId?: string) {
    this.superOnly(u);
    const list = await this.prisma.adminSession.findMany({ where: adminId ? { adminId } : {}, orderBy: { createdAt: 'desc' }, take: 300, include: { admin: { select: { name: true, email: true } } } });
    return list.map(({ userAgent, ...s }) => ({ ...s, current: s.id === (u as any).sid, active: !s.endedAt && s.expiresAt > new Date() }));
  }
  @Post('sessions/:id/end')
  async endSession(@User() u: Principal, @Param('id') id: string) {
    this.superOnly(u);
    await this.prisma.adminSession.updateMany({ where: { id, endedAt: null }, data: { endedAt: new Date(), endReason: 'Logged out by a super admin' } });
    await audit(this.prisma, u, 'admin.session_end', id);
    return { ok: true };
  }
  @Post('accounts/:id/logout-all')
  async endAll(@User() u: Principal, @Param('id') id: string) {
    this.superOnly(u);
    const r = await this.prisma.adminSession.updateMany({ where: { adminId: id, endedAt: null, ...(id === u.id ? { id: { not: (u as any).sid } } : {}) }, data: { endedAt: new Date(), endReason: 'Logged out by a super admin' } });
    await audit(this.prisma, u, 'admin.logout_all', id);
    return { ended: r.count };
  }

  @Get('audit')
  auditLogs(@User() u: Principal, @Query('take') take = '200') { this.superOnly(u); return this.prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: Math.min(+take, 1000), include: { admin: { select: { name: true } } } }); }

  @Get('settings')
  async settings() { return Object.fromEntries((await this.prisma.setting.findMany()).map(s => [s.key, s.value])); }

  @Put('settings')
  async saveSettings(@User() u: Principal, @Body() b: Record<string, any>) {
    for (const [key, value] of Object.entries(b)) await this.prisma.setting.upsert({ where: { key }, create: { key, value }, update: { value } });
    await audit(this.prisma, u, 'settings.update', undefined, b);
    return { ok: true };
  }
}
