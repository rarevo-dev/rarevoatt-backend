import { Body, Controller, ForbiddenException, Get, NotFoundException, Param, Patch, Post, Put, Query } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User } from '../common/auth.guard';
import { audit } from '../common/audit';

@Kind('admin') @Controller('admin')
export class AdminController {
  constructor(private prisma: PrismaService) {}
  private superOnly(u: Principal) { if (u.kind !== 'admin' || u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Super admin only'); }

  @Get('accounts')
  accounts(@User() u: Principal) { this.superOnly(u); return this.prisma.admin.findMany({ select: { id: true, name: true, email: true, role: true, active: true, createdAt: true, offices: { select: { id: true, name: true } }, _count: { select: { sessions: { where: { revokedAt: null, expiresAt: { gt: new Date() } } } } } } }); }

  @Post('accounts')
  async create(@User() u: Principal, @Body() b: { name: string; email: string; password: string; role: any; officeIds?: string[] }) {
    this.superOnly(u);
    const a = await this.prisma.admin.create({ data: { name: b.name, email: b.email.toLowerCase(), role: b.role || 'ADMIN', passwordHash: await bcrypt.hash(b.password, 12), offices: { connect: (b.officeIds || []).map(id => ({ id })) } } });
    await audit(this.prisma, u, 'admin.create', a.id);
    return { id: a.id };
  }

  @Patch('accounts/:id')
  async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    this.superOnly(u);
    const data: any = { name: b.name, role: b.role, active: b.active };
    if (b.password) data.passwordHash = await bcrypt.hash(b.password, 12);
    if (b.officeIds) data.offices = { set: b.officeIds.map((x: string) => ({ id: x })) };
    await this.prisma.admin.update({ where: { id }, data });
    if (b.active === false || b.password) await this.prisma.adminSession.updateMany({ where: { adminId: id, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: u.id } });
    await audit(this.prisma, u, 'admin.update', id, { ...b, password: b.password ? '***' : undefined });
    return { ok: true };
  }

  /** Admin logins per browser/device. Without accountId: every logged-in session of every admin. */
  @Get('sessions')
  async sessions(@User() u: Principal, @Query('accountId') accountId?: string) {
    this.superOnly(u);
    const where: any = accountId ? { adminId: accountId } : { revokedAt: null, expiresAt: { gt: new Date() } };
    const list = await this.prisma.adminSession.findMany({ where, orderBy: [{ revokedAt: { sort: 'desc', nulls: 'first' } }, { lastSeen: 'desc' }], take: 100, include: { admin: { select: { id: true, name: true, email: true, role: true } } } });
    const me = u.kind === 'admin' ? u.sessionId : undefined;
    return list.map(s => ({ ...s, current: s.id === me, active: !s.revokedAt && s.expiresAt > new Date() }));
  }

  /** Logs out one admin session (one browser/device). */
  @Post('sessions/:id/logout')
  async logoutSession(@User() u: Principal, @Param('id') id: string) {
    this.superOnly(u);
    const s = await this.prisma.adminSession.findUnique({ where: { id } });
    if (!s) throw new NotFoundException();
    await this.prisma.adminSession.update({ where: { id }, data: { revokedAt: s.revokedAt ?? new Date(), revokedBy: s.revokedBy ?? u.id } });
    await audit(this.prisma, u, 'admin.session_logout', s.adminId, { sessionId: id, device: s.device });
    return { ok: true };
  }

  /** Logs out every session of an admin account, except the one making the request. */
  @Post('accounts/:id/logout-all')
  async logoutAll(@User() u: Principal, @Param('id') id: string) {
    this.superOnly(u);
    const me = u.kind === 'admin' ? u.sessionId : undefined;
    const r = await this.prisma.adminSession.updateMany({ where: { adminId: id, revokedAt: null, id: me ? { not: me } : undefined }, data: { revokedAt: new Date(), revokedBy: u.id } });
    await audit(this.prisma, u, 'admin.session_logout_all', id, { count: r.count });
    return { ok: true, loggedOut: r.count };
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
