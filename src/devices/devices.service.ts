import { Injectable } from '@nestjs/common';
import { Platform, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

export interface DeviceInfo {
  deviceId: string;
  platform: Platform;
  model?: string;
  os?: string;
  appVersion?: string;
  userAgent?: string;
  fcmToken?: string;
  latitude?: number;
  longitude?: number;
  ip?: string;
}

const PLATFORMS: Platform[] = ['ANDROID', 'IOS', 'WEB'];

/** Reads device details sent by the app (login, logout, device requests). */
export function deviceFrom(b: any, ip?: string): DeviceInfo | null {
  if (!b?.deviceId || typeof b.deviceId !== 'string') return null;
  const num = (v: any) => (v == null || v === '' || isNaN(+v) ? undefined : +v);
  const str = (v: any, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : undefined);
  return {
    deviceId: b.deviceId.slice(0, 100),
    platform: PLATFORMS.includes(b.platform) ? b.platform : 'ANDROID',
    model: str(b.model), os: str(b.os), appVersion: str(b.appVersion, 50), userAgent: str(b.userAgent, 400), fcmToken: str(b.fcmToken, 400),
    latitude: num(b.latitude), longitude: num(b.longitude), ip,
  };
}

export const describe = (d: { model?: string | null; platform?: string | null; os?: string | null }) =>
  [d.model || (d.platform === 'WEB' ? 'Web browser' : d.platform === 'IOS' ? 'iPhone' : 'Android phone'), d.os].filter(Boolean).join(', ');

/** One device per employee ID: login, logout, history and admin logout. */
@Injectable()
export class DevicesService {
  constructor(private prisma: PrismaService, private notify: NotificationsService) {}

  event(employeeId: string, action: string, d: Partial<DeviceInfo> | null, extra: { note?: string; byAdminId?: string } = {}) {
    return this.prisma.deviceEvent.create({
      data: { employeeId, action, deviceId: d?.deviceId, platform: d?.platform, model: d && (d.model || d.platform) ? describe(d) : undefined, latitude: d?.latitude, longitude: d?.longitude, ip: d?.ip, ...extra },
    });
  }

  /** The device this employee is logged in on, other than `exceptDeviceId`. */
  activeOther(employeeId: string, exceptDeviceId: string) {
    return this.prisma.deviceRegistration.findFirst({ where: { employeeId, active: true, deviceId: { not: exceptDeviceId } }, orderBy: { lastSeen: 'desc' } });
  }

  /** Marks the device logged in (creates it on first login) and records the login with its location. */
  async login(employeeId: string, d: DeviceInfo) {
    const existing = await this.prisma.deviceRegistration.findUnique({ where: { employeeId_deviceId: { employeeId, deviceId: d.deviceId } } });
    const loc = d.latitude != null && d.longitude != null ? { lastLat: d.latitude, lastLng: d.longitude } : {};
    const info = { platform: d.platform, model: d.model, os: d.os, appVersion: d.appVersion, userAgent: d.userAgent, fcmToken: d.fcmToken };
    const dev = existing
      ? await this.prisma.deviceRegistration.update({ where: { id: existing.id }, data: { ...info, ...loc, active: true, loggedOutAt: null, lastSeen: new Date() } })
      : await this.prisma.deviceRegistration.create({ data: { employeeId, deviceId: d.deviceId, ...info, ...loc, firstLat: d.latitude, firstLng: d.longitude } });
    await this.event(employeeId, existing ? 'LOGIN' : 'NEW_DEVICE', d);
    // A pending request from this device is done once it can log in.
    await this.prisma.deviceRequest.updateMany({ where: { employeeId, deviceId: d.deviceId, status: 'PENDING' }, data: { status: 'APPROVED', decidedAt: new Date(), adminNote: 'Logged in' } });
    return { device: dev, isNew: !existing };
  }

  async logout(employeeId: string, d: Partial<DeviceInfo> & { deviceId: string }) {
    const dev = await this.prisma.deviceRegistration.findUnique({ where: { employeeId_deviceId: { employeeId, deviceId: d.deviceId } } });
    if (!dev) return;
    const loc = d.latitude != null && d.longitude != null ? { lastLat: d.latitude, lastLng: d.longitude } : {};
    await this.prisma.deviceRegistration.update({ where: { id: dev.id }, data: { active: false, loggedOutAt: new Date(), pushSub: Prisma.DbNull, ...loc } });
    await this.event(employeeId, 'LOGOUT', { ...d, platform: dev.platform, model: dev.model ?? undefined, os: dev.os ?? undefined });
  }

  /** Logs out every device of an employee (admin action, password reset, deactivation). Ends their sessions too. */
  async logoutAll(employeeId: string, action: string, extra: { note?: string; byAdminId?: string } = {}) {
    const devs = await this.prisma.deviceRegistration.findMany({ where: { employeeId, active: true } });
    await this.prisma.deviceRegistration.updateMany({ where: { employeeId, active: true }, data: { active: false, loggedOutAt: new Date() } });
    await this.prisma.employeeCredential.updateMany({ where: { employeeId }, data: { tokenVersion: { increment: 1 } } });
    for (const d of devs) await this.event(employeeId, action, { deviceId: d.deviceId, platform: d.platform, model: d.model ?? undefined, os: d.os ?? undefined }, extra);
    return devs.length;
  }

  /** Employee is blocked on a new device and asks an admin to log out the other one. */
  async request(employee: { id: string; name: string; employeeCode: string }, d: DeviceInfo, note?: string) {
    const pending = await this.prisma.deviceRequest.findFirst({ where: { employeeId: employee.id, deviceId: d.deviceId, status: 'PENDING' } });
    const data = { platform: d.platform, model: describe(d), note: note?.slice(0, 500), latitude: d.latitude, longitude: d.longitude };
    const r = pending
      ? await this.prisma.deviceRequest.update({ where: { id: pending.id }, data })
      : await this.prisma.deviceRequest.create({ data: { employeeId: employee.id, deviceId: d.deviceId, ...data } });
    await this.event(employee.id, 'LOGOUT_REQUEST', d, { note: note?.slice(0, 500) });
    await this.notify.toAdmins('device_request', 'Device change request', `${employee.name} (${employee.employeeCode}) wants to log in on ${describe(d)}${note ? `: "${note.slice(0, 120)}"` : ''}. Approve to log out their other device.`, { requestId: r.id });
    return r;
  }
}
