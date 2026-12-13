import { Body, Controller, Get, Post, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { PrismaService } from '../common/prisma.service';
import { AllowPasswordChange, Principal, Public, User } from '../common/auth.guard';
import { audit } from '../common/audit';

@Controller('auth')
export class AuthController {
  constructor(private prisma: PrismaService, private jwt: JwtService) {}

  @Public() @Post('admin/login')
  async adminLogin(@Body() b: { email: string; password: string }) {
    const a = await this.prisma.admin.findUnique({ where: { email: (b.email || '').toLowerCase() } });
    if (!a || !a.active || !(await bcrypt.compare(b.password || '', a.passwordHash))) throw new UnauthorizedException('Invalid email or password');
    await audit(this.prisma, { kind: 'admin', id: a.id, role: a.role, officeIds: null }, 'admin.login');
    return { token: await this.jwt.signAsync({ sub: a.id, kind: 'admin' }, { expiresIn: '12h' }), admin: { id: a.id, name: a.name, email: a.email, role: a.role } };
  }

  @Public() @Post('employee/login')
  async employeeLogin(@Body() b: { employeeCode: string; password: string; deviceId?: string; platform?: 'ANDROID' | 'IOS'; fcmToken?: string; appVersion?: string }) {
    const e = await this.prisma.employee.findUnique({ where: { employeeCode: (b.employeeCode || '').toUpperCase().trim() }, include: { credential: true } });
    if (!e || !e.active || !e.credential || !(await bcrypt.compare(b.password || '', e.credential.passwordHash))) throw new UnauthorizedException('Invalid Employee ID or password');
    if (b.deviceId && b.platform) {
      await this.prisma.deviceRegistration.upsert({
        where: { employeeId_deviceId: { employeeId: e.id, deviceId: b.deviceId } },
        create: { employeeId: e.id, deviceId: b.deviceId, platform: b.platform, fcmToken: b.fcmToken, appVersion: b.appVersion },
        update: { fcmToken: b.fcmToken, appVersion: b.appVersion, lastSeen: new Date() },
      });
    }
    await audit(this.prisma, { kind: 'employee', id: e.id }, 'employee.login', b.deviceId);
    const token = await this.jwt.signAsync({ sub: e.id, kind: 'employee', tv: e.credential.tokenVersion }, { expiresIn: '60d' });
    return { token, mustChangePassword: e.credential.mustChangePassword, employee: { id: e.id, name: e.name, employeeCode: e.employeeCode } };
  }

  @AllowPasswordChange() @Post('employee/change-password')
  async changePassword(@User() u: Principal, @Body() b: { currentPassword: string; newPassword: string }) {
    if (u.kind !== 'employee') throw new UnauthorizedException();
    if (!b.newPassword || b.newPassword.length < 8) throw new BadRequestException('Password must be at least 8 characters');
    const c = await this.prisma.employeeCredential.findUnique({ where: { employeeId: u.id } });
    if (!c || !(await bcrypt.compare(b.currentPassword || '', c.passwordHash))) throw new UnauthorizedException('Current password is wrong');
    const upd = await this.prisma.employeeCredential.update({ where: { employeeId: u.id }, data: { passwordHash: await bcrypt.hash(b.newPassword, 12), mustChangePassword: false, tokenVersion: { increment: 1 } } });
    await audit(this.prisma, u, 'employee.password_changed');
    return { token: await this.jwt.signAsync({ sub: u.id, kind: 'employee', tv: upd.tokenVersion }, { expiresIn: '60d' }) };
  }

  /** Employees can't reset their own password without an admin; this logs a request admins see. */
  @Public() @Post('employee/forgot-password')
  async forgot(@Body() b: { employeeCode: string }) {
    const e = await this.prisma.employee.findUnique({ where: { employeeCode: (b.employeeCode || '').toUpperCase().trim() } });
    if (e) await this.prisma.notification.create({ data: { forAdmins: true, type: 'password_reset_request', title: 'Password reset requested', body: `${e.name} (${e.employeeCode}) asked for a password reset.` } });
    return { ok: true, message: 'If the Employee ID exists, your admin has been notified to reset your password.' };
  }

  @AllowPasswordChange() @Post('logout')
  async logout(@User() u: Principal, @Body() b: { deviceId?: string }) {
    if (u.kind === 'employee' && b.deviceId) await this.prisma.deviceRegistration.deleteMany({ where: { employeeId: u.id, deviceId: b.deviceId } });
    return { ok: true };
  }

  @AllowPasswordChange() @Get('me')
  async me(@User() u: Principal) {
    if (u.kind === 'admin') return this.prisma.admin.findUnique({ where: { id: u.id }, select: { id: true, name: true, email: true, role: true } });
    return this.prisma.employee.findUnique({ where: { id: u.id }, include: { department: true, office: true, shift: true, credential: { select: { mustChangePassword: true } } } });
  }
}
