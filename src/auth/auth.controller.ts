import { Body, Controller, Get, Param, Post, Req, NotFoundException, UnauthorizedException, BadRequestException, ConflictException } from '@nestjs/common';
import { Request } from 'express';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../common/prisma.service';
import { AllowPasswordChange, Principal, Public, User } from '../common/auth.guard';
import { audit } from '../common/audit';
import { permsFor, uaLabel } from '../common/permissions';
import { DevicesService, describe, deviceFrom } from '../devices/devices.service';
import { NotificationsService } from '../notifications/notifications.service';

export const clientIp = (req: Request) => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim() || undefined;
export const mapLink = (lat: number, lng: number) => `https://maps.google.com/?q=${lat},${lng}`;

@Controller('auth')
export class AuthController {
  constructor(private prisma: PrismaService, private jwt: JwtService, private devices: DevicesService, private notify: NotificationsService) {}

  @Public() @Post('admin/login')
  async adminLogin(@Body() b: { email: string; password: string }, @Req() req: Request) {
    const a = await this.prisma.admin.findUnique({ where: { email: (b.email || '').toLowerCase() }, include: { customRole: true } });
    const ip = clientIp(req), userAgent = String(req.headers['user-agent'] || '').slice(0, 400);
    if (!a || !a.active || !(await bcrypt.compare(b.password || '', a.passwordHash))) {
      if (a) await audit(this.prisma, { kind: 'admin', id: a.id, role: a.role, officeIds: null }, 'admin.login_failed', a.id, { ip, device: uaLabel(userAgent) });
      throw new UnauthorizedException('Invalid email or password');
    }
    const s = await this.prisma.adminSession.create({ data: { adminId: a.id, ip, userAgent, device: uaLabel(userAgent), expiresAt: new Date(Date.now() + 12 * 3600_000) } });
    await audit(this.prisma, { kind: 'admin', id: a.id, role: a.role, officeIds: null }, 'admin.login', a.id, { ip, device: s.device });
    return { token: await this.jwt.signAsync({ sub: a.id, kind: 'admin', sid: s.id }, { expiresIn: '12h' }), admin: { id: a.id, name: a.name, email: a.email, role: a.role, roleName: a.customRole?.name, perms: permsFor(a.role, a.customRole) } };
  }

  /** The signed-in admin's own logins (this browser is marked current). */
  @Get('admin/sessions')
  async mySessions(@User() u: Principal) {
    if (u.kind !== 'admin') throw new UnauthorizedException();
    const list = await this.prisma.adminSession.findMany({ where: { adminId: u.id }, orderBy: { createdAt: 'desc' }, take: 50, select: { id: true, ip: true, device: true, createdAt: true, lastSeen: true, expiresAt: true, endedAt: true, endReason: true } });
    return list.map(s => ({ ...s, current: s.id === u.sid, active: !s.endedAt && s.expiresAt > new Date() }));
  }

  @Post('admin/sessions/:id/end')
  async endMySession(@User() u: Principal, @Param('id') id: string) {
    if (u.kind !== 'admin') throw new UnauthorizedException();
    const r = await this.prisma.adminSession.updateMany({ where: { id, adminId: u.id, endedAt: null }, data: { endedAt: new Date(), endReason: 'Logged out by you from another device' } });
    if (!r.count) throw new NotFoundException();
    return { ok: true };
  }

  private async checkEmployee(b: { employeeCode: string; password: string }) {
    const e = await this.prisma.employee.findUnique({ where: { employeeCode: (b.employeeCode || '').toUpperCase().trim() }, include: { credential: true } });
    if (!e || !e.active || !e.credential || !(await bcrypt.compare(b.password || '', e.credential.passwordHash))) throw new UnauthorizedException('Invalid Employee ID or password');
    return e;
  }

  /**
   * Employee login. One ID can be logged in on one device at a time: if another device is still logged in,
   * this one is refused with DEVICE_LOCKED and the employee can log out there or ask an admin (device-request).
   */
  @Public() @Post('employee/login')
  async employeeLogin(@Body() b: any, @Req() req: Request) {
    const e = await this.checkEmployee(b);
    const d = deviceFrom(b, clientIp(req));
    if (!d) throw new BadRequestException('Please update the RarevoAtt app to log in.');
    // The test login for Google Play's reviewers (setting): they use several phones and can not wait for an approval.
    const review = String((await this.prisma.setting.findUnique({ where: { key: 'reviewEmployeeCode' } }))?.value ?? '').trim().toUpperCase(), tester = !!review && review === e.employeeCode.toUpperCase();
    const other = tester ? null : await this.devices.activeOther(e.id, d.deviceId);
    if (other) {
      await this.devices.event(e.id, 'BLOCKED', d);
      const pending = await this.prisma.deviceRequest.findFirst({ where: { employeeId: e.id, deviceId: d.deviceId, status: 'PENDING' } });
      await this.notify.toAdmins('device_blocked', `${e.name} tried to log in on another device`, `${e.employeeCode} is logged in on ${describe(other)} and tried ${describe(d)}.`);
      const since = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(other.lastSeen);
      throw new ConflictException({
        statusCode: 409, code: 'DEVICE_LOCKED',
        message: `Your ID is already logged in on another device (${describe(other)}, since ${since}). Log out on that device first, or send a request to your admin to log it out.`,
        activeDevice: { name: describe(other), platform: other.platform, since: other.lastSeen }, requestPending: !!pending,
      });
    }
    const approval = tester ? null : await this.devices.approvalFor(e.id, d.deviceId);
    if (approval === false) {
      await this.devices.event(e.id, 'BLOCKED', d, { note: 'Login after logout needs admin approval' });
      const pending = await this.prisma.deviceRequest.findFirst({ where: { employeeId: e.id, deviceId: d.deviceId, status: 'PENDING' } });
      const rejected = !pending && await this.prisma.deviceRequest.findFirst({ where: { employeeId: e.id, deviceId: d.deviceId, status: 'REJECTED' }, orderBy: { decidedAt: 'desc' } });
      throw new ConflictException({
        statusCode: 409, code: 'APPROVAL_REQUIRED',
        message: pending ? 'Your login request is waiting for your admin. You can log in once it is approved.'
          : 'You logged out earlier, so your admin must approve this login. Send a request to your admin.',
        requestPending: !!pending, lastRejected: rejected ? { note: rejected.adminNote, at: rejected.decidedAt } : null,
      });
    }
    const { device, isNew } = await this.devices.login(e.id, d);
    const where = d.latitude != null ? ` at ${mapLink(d.latitude, d.longitude!)}` : '';
    if (isNew) await this.notify.toAdmins('device_new', `${e.name} logged in on a new device`, `${e.employeeCode}: ${describe(d)}${where}.`);
    else await this.notify.toAdmins('device_login', `${e.name} logged in`, `${e.employeeCode} logged in again on the same device (${describe(d)})${approval ? ' with your approval' : ''}${where}.`);
    await audit(this.prisma, { kind: 'employee', id: e.id }, 'employee.login', d.deviceId);
    const token = await this.jwt.signAsync({ sub: e.id, kind: 'employee', tv: e.credential!.tokenVersion, did: device.deviceId }, { expiresIn: '60d' });
    return { token, mustChangePassword: e.credential!.mustChangePassword, employee: { id: e.id, name: e.name, employeeCode: e.employeeCode } };
  }

  /** Blocked on a new device: ask an admin to log out the other device. Needs the password, so only the employee can ask. */
  @Public() @Post('employee/device-request')
  async deviceRequest(@Body() b: any, @Req() req: Request) {
    const e = await this.checkEmployee(b);
    const d = deviceFrom(b, clientIp(req));
    if (!d) throw new BadRequestException('Please update the RarevoAtt app.');
    await this.devices.request(e, d, typeof b.note === 'string' ? b.note.trim() : undefined);
    return { ok: true, message: 'Request sent. You can log in here once your admin approves it.' };
  }

  @AllowPasswordChange() @Post('employee/change-password')
  async changePassword(@User() u: Principal, @Body() b: { currentPassword: string; newPassword: string }) {
    if (u.kind !== 'employee') throw new UnauthorizedException();
    if (!b.newPassword || b.newPassword.length < 8) throw new BadRequestException('Password must be at least 8 characters');
    const c = await this.prisma.employeeCredential.findUnique({ where: { employeeId: u.id } });
    if (!c || !(await bcrypt.compare(b.currentPassword || '', c.passwordHash))) throw new UnauthorizedException('Current password is wrong');
    const upd = await this.prisma.employeeCredential.update({ where: { employeeId: u.id }, data: { passwordHash: await bcrypt.hash(b.newPassword, 12), mustChangePassword: false, tokenVersion: { increment: 1 } } });
    await audit(this.prisma, u, 'employee.password_changed');
    return { token: await this.jwt.signAsync({ sub: u.id, kind: 'employee', tv: upd.tokenVersion, did: u.deviceId }, { expiresIn: '60d' }) };
  }

  /** Employees can't reset their own password without an admin; this logs a request admins see. */
  @Public() @Post('employee/forgot-password')
  async forgot(@Body() b: { employeeCode: string }) {
    const e = await this.prisma.employee.findUnique({ where: { employeeCode: (b.employeeCode || '').toUpperCase().trim() } });
    if (e) await this.prisma.notification.create({ data: { forAdmins: true, type: 'password_reset_request', title: 'Password reset requested', body: `${e.name} (${e.employeeCode}) asked for a password reset.` } });
    return { ok: true, message: 'If the Employee ID exists, your admin has been notified to reset your password.' };
  }

  @AllowPasswordChange() @Post('logout')
  async logout(@User() u: Principal, @Body() b: any, @Req() req: Request) {
    if (u.kind === 'admin' && u.sid) await this.prisma.adminSession.updateMany({ where: { id: u.sid, endedAt: null }, data: { endedAt: new Date(), endReason: 'Logged out' } });
    if (u.kind === 'employee') {
      const d = deviceFrom({ ...b, deviceId: b.deviceId || u.deviceId }, clientIp(req));
      if (d) {
        await this.devices.logout(u.id, d);
        const e = await this.prisma.employee.findUnique({ where: { id: u.id } });
        if (e) await this.notify.toAdmins('device_logout', `${e.name} logged out`, `${e.employeeCode} logged out of ${describe(d)}${d.latitude != null ? ` at ${mapLink(d.latitude, d.longitude!)}` : ''}. Logging in again needs your approval.`);
      }
    }
    return { ok: true };
  }

  @AllowPasswordChange() @Get('me')
  async me(@User() u: Principal) {
    if (u.kind === 'admin') {
      const a = await this.prisma.admin.findUnique({ where: { id: u.id }, select: { id: true, name: true, email: true, role: true, customRole: { select: { name: true } } } });
      return { ...a, roleName: a?.customRole?.name, perms: u.perms ?? null };
    }
    return this.prisma.employee.findUnique({ where: { id: u.id }, include: { department: true, office: true, shift: true, credential: { select: { mustChangePassword: true } } } });
  }
}
