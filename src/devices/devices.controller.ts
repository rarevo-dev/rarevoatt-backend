import { BadRequestException, Body, Controller, Get, NotFoundException, Param, Patch, Post, Query } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { audit } from '../common/audit';
import { NotificationsService } from '../notifications/notifications.service';
import { DevicesService } from './devices.service';

/** Admin: devices each employee uses, login/logout history with location, and device change requests. */
@Kind('admin') @Controller()
export class DevicesController {
  constructor(private prisma: PrismaService, private devices: DevicesService, private notify: NotificationsService) {}

  private async employee(u: Principal, id: string) {
    const e = await this.prisma.employee.findFirst({ where: { id, ...employeeScope(u) } });
    if (!e) throw new NotFoundException();
    return e;
  }

  @Get('employees/:id/devices')
  async list(@User() u: Principal, @Param('id') id: string) {
    await this.employee(u, id);
    const [devices, events, requests] = await Promise.all([
      this.prisma.deviceRegistration.findMany({
        where: { employeeId: id }, orderBy: [{ active: 'desc' }, { lastSeen: 'desc' }],
        select: { id: true, deviceId: true, platform: true, model: true, os: true, appVersion: true, active: true, firstSeen: true, firstLat: true, firstLng: true, lastLat: true, lastLng: true, lastSeen: true, loggedOutAt: true, credId: true },
      }),
      this.prisma.deviceEvent.findMany({ where: { employeeId: id }, orderBy: { at: 'desc' }, take: 100 }),
      this.prisma.deviceRequest.findMany({ where: { employeeId: id }, orderBy: { createdAt: 'desc' }, take: 20 }),
    ]);
    return { devices: devices.map(({ credId, ...d }) => ({ ...d, faceIdSetUp: !!credId })), events, requests };
  }

  /** Logs the employee out of their device(s) so they can log in on another one. */
  @Post('employees/:id/devices/logout')
  async logout(@User() u: Principal, @Param('id') id: string, @Body() b: { note?: string }) {
    const e = await this.employee(u, id);
    const n = await this.devices.logoutAll(id, 'ADMIN_LOGOUT', { note: b?.note?.slice(0, 500), byAdminId: u.id });
    await this.prisma.deviceRequest.updateMany({ where: { employeeId: id, status: 'PENDING' }, data: { status: 'APPROVED', decidedBy: u.id, decidedAt: new Date(), adminNote: b?.note?.slice(0, 500) } });
    await audit(this.prisma, u, 'device.logout', id, { note: b?.note });
    await this.notify.toEmployee(id, 'device_logout', 'You were logged out by your admin', `${b?.note ? `Note: ${b.note}. ` : ''}To log in again, send a login request from the app.`);
    return { ok: true, loggedOut: n, employee: e.employeeCode };
  }

  /** Logs out one device of the employee; their token on that device stops working at once. */
  @Post('employees/:id/devices/:deviceRowId/logout')
  async logoutOne(@User() u: Principal, @Param('id') id: string, @Param('deviceRowId') rowId: string, @Body() b: { note?: string }) {
    await this.employee(u, id);
    const dev = await this.prisma.deviceRegistration.findFirst({ where: { id: rowId, employeeId: id } });
    if (!dev) throw new NotFoundException();
    if (dev.active) {
      await this.prisma.deviceRegistration.update({ where: { id: dev.id }, data: { active: false, loggedOutAt: new Date() } });
      await this.devices.event(id, 'ADMIN_LOGOUT', { deviceId: dev.deviceId, platform: dev.platform, model: dev.model ?? undefined, os: dev.os ?? undefined }, { note: b?.note?.slice(0, 500), byAdminId: u.id });
      await this.notify.toEmployee(id, 'device_logout', 'You were logged out by your admin', `${b?.note ? `Note: ${b.note}. ` : ''}To log in again, send a login request from the app.`);
    }
    await audit(this.prisma, u, 'device.logout_one', id, { deviceRowId: rowId, note: b?.note });
    return { ok: true };
  }

  /** Every logged-in device, for the Devices & Logins page. */
  @Get('devices/active')
  active(@User() u: Principal) {
    return this.prisma.deviceRegistration.findMany({
      where: { active: true, employee: employeeScope(u) }, orderBy: { lastSeen: 'desc' },
      select: { id: true, deviceId: true, platform: true, model: true, os: true, appVersion: true, firstSeen: true, firstLat: true, firstLng: true, lastLat: true, lastLng: true, lastSeen: true, credId: true, employee: { select: { id: true, name: true, employeeCode: true } } },
    }).then(l => l.map(({ credId, ...d }) => ({ ...d, faceIdSetUp: !!credId })));
  }

  /** Recent logins, logouts and blocked attempts across all employees. */
  @Get('device-events')
  events(@User() u: Principal, @Query('take') take = '200') {
    return this.prisma.deviceEvent.findMany({ where: { employee: employeeScope(u) }, orderBy: { at: 'desc' }, take: Math.min(+take || 200, 1000), include: { employee: { select: { id: true, name: true, employeeCode: true } } } });
  }

  @Get('device-requests')
  requests(@User() u: Principal, @Query('status') status?: string) {
    return this.prisma.deviceRequest.findMany({
      where: { status: status || undefined, employee: employeeScope(u) },
      include: { employee: { select: { id: true, name: true, employeeCode: true, devices: { where: { active: true }, select: { model: true, os: true, platform: true, lastSeen: true } } } } },
      orderBy: { createdAt: 'desc' }, take: 200,
    });
  }

  /** Approve = log out the other device so the employee can log in on the requested one. */
  @Patch('device-requests/:id')
  async decide(@User() u: Principal, @Param('id') rid: string, @Body() b: { status: 'APPROVED' | 'REJECTED'; note?: string }) {
    if (!['APPROVED', 'REJECTED'].includes(b?.status)) throw new BadRequestException('status must be APPROVED or REJECTED');
    const r = await this.prisma.deviceRequest.findUnique({ where: { id: rid } });
    if (!r) throw new NotFoundException();
    await this.employee(u, r.employeeId);
    if (b.status === 'APPROVED' && r.kind === 'DEVICE') await this.devices.logoutAll(r.employeeId, 'ADMIN_LOGOUT', { note: b.note || 'Device change request approved', byAdminId: u.id });
    const upd = await this.prisma.deviceRequest.update({ where: { id: rid }, data: { status: b.status, adminNote: b.note?.slice(0, 500), decidedBy: u.id, decidedAt: new Date() } });
    await audit(this.prisma, u, 'device.request_' + b.status.toLowerCase(), r.employeeId, { requestId: rid, note: b.note });
    return upd;
  }
}
