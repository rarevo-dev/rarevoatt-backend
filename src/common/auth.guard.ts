import { CanActivate, ExecutionContext, Injectable, SetMetadata, UnauthorizedException, ForbiddenException, createParamDecorator } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from './prisma.service';
import { allowed, permsFor, sectionOf } from './permissions';

export type Principal =
  | { kind: 'admin'; id: string; role: string; officeIds: string[] | null; perms?: string[] | null; sid?: string }
  | { kind: 'employee'; id: string; deviceId?: string };

export const Kind = (...kinds: ('admin' | 'employee')[]) => SetMetadata('kinds', kinds);
export const Public = () => SetMetadata('public', true);
export const AllowPasswordChange = () => SetMetadata('pwchange', true);
export const User = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => ctx.switchToHttp().getRequest().user);

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private jwt: JwtService, private reflector: Reflector, private prisma: PrismaService) {}

  async canActivate(ctx: ExecutionContext) {
    const meta = <T>(k: string) => this.reflector.getAllAndOverride<T>(k, [ctx.getHandler(), ctx.getClass()]);
    if (meta<boolean>('public')) return true;
    const req = ctx.switchToHttp().getRequest();
    const token = (req.headers.authorization || '').replace(/^Bearer /, '') || req.query?.token;
    if (!token) throw new UnauthorizedException();
    let p: any;
    try { p = await this.jwt.verifyAsync(token); } catch { throw new UnauthorizedException(); }

    if (p.kind === 'admin') {
      const a = await this.prisma.admin.findUnique({ where: { id: p.sub }, include: { offices: true, customRole: true } });
      if (!a || !a.active) throw new UnauthorizedException();
      // Each login is a session: logging out, or a super admin ending it, stops this token.
      if (!p.sid) throw new UnauthorizedException('SESSION_EXPIRED');
      const s = await this.prisma.adminSession.findUnique({ where: { id: p.sid } });
      if (!s || s.adminId !== a.id || s.endedAt) throw new UnauthorizedException('SESSION_ENDED');
      if (Date.now() - +s.lastSeen > 60_000) this.prisma.adminSession.update({ where: { id: s.id }, data: { lastSeen: new Date() } }).catch(() => {});
      const perms = permsFor(a.role, a.customRole);
      const section = sectionOf(req.originalUrl || req.url, req.method);
      if (section && !allowed(perms, section, req.method)) throw new ForbiddenException(section === 'accounts' ? 'Only a super admin can do this' : 'Your role does not allow this');
      req.user = { kind: 'admin', id: a.id, role: a.role, officeIds: a.role === 'SUPER_ADMIN' || a.offices.length === 0 ? null : a.offices.map(o => o.id), perms, sid: s.id };
    } else {
      const e = await this.prisma.employee.findUnique({ where: { id: p.sub }, include: { credential: true } });
      if (!e || !e.active || !e.credential || e.credential.tokenVersion !== p.tv) throw new UnauthorizedException();
      // Sessions are tied to a device: logged out there (by the employee or an admin) = this token stops working.
      if (p.did) {
        const dev = await this.prisma.deviceRegistration.findUnique({ where: { employeeId_deviceId: { employeeId: e.id, deviceId: p.did } }, select: { active: true } });
        if (!dev?.active) throw new UnauthorizedException('DEVICE_LOGGED_OUT');
      }
      if (e.credential.mustChangePassword && !meta<boolean>('pwchange')) throw new ForbiddenException('PASSWORD_CHANGE_REQUIRED');
      req.user = { kind: 'employee', id: e.id, deviceId: p.did };
    }
    const kinds = meta<string[]>('kinds');
    if (kinds && !kinds.includes(req.user.kind)) throw new ForbiddenException();
    return true;
  }
}

/** Prisma where-clause limiting employees to an admin's office scope. */
export function employeeScope(u: Principal) {
  if (u.kind === 'admin' && u.officeIds) return { officeId: { in: u.officeIds } };
  return {};
}
