import { Body, Controller, ForbiddenException, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User } from '../common/auth.guard';
import { audit } from '../common/audit';

@Kind('admin') @Controller('admin')
export class AdminController {
  constructor(private prisma: PrismaService) {}
  private superOnly(u: Principal) { if (u.kind !== 'admin' || u.role !== 'SUPER_ADMIN') throw new ForbiddenException('Super admin only'); }

  @Get('accounts')
  accounts(@User() u: Principal) { this.superOnly(u); return this.prisma.admin.findMany({ select: { id: true, name: true, email: true, role: true, active: true, createdAt: true, offices: { select: { id: true, name: true } } } }); }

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
    await audit(this.prisma, u, 'admin.update', id, { ...b, password: b.password ? '***' : undefined });
    return { ok: true };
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
