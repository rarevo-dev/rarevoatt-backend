import { Body, Controller, Delete, Get, Param, Patch, Post, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User } from '../common/auth.guard';
import { audit } from '../common/audit';
import { coverRadius } from '../common/zone';
import { BadRequestException, Req } from '@nestjs/common';
import { Request } from 'express';
import { isIP } from 'net';
import { clientIp, normBssid } from '../common/wifi';
import { Prisma } from '@prisma/client';
import { cleanDetection } from '../attendance/detection';

/** Detection settings from a form: only valid ones; none = use the next level. */
const detectionData = (b: any) => ('detection' in b ? { detection: Object.keys(cleanDetection(b.detection)).length ? (cleanDetection(b.detection) as any) : Prisma.DbNull } : {});

/** Circle (radius) or square drawn on the building (metres from the centre to each side, at least 5 m). */
function geoData(b: any) {
  const square = b.shape === 'SQUARE';
  const m = (v: any) => Math.max(5, Math.min(2000, +v || 20));
  const sides = square ? { northM: m(b.northM), southM: m(b.southM), eastM: m(b.eastM), westM: m(b.westM) } : { northM: null, southM: null, eastM: null, westM: null };
  return { latitude: +b.latitude, longitude: +b.longitude, shape: square ? 'SQUARE' : 'CIRCLE', ...sides, rotationDeg: square ? ((+b.rotationDeg || 0) % 360) : 0,
    radiusM: square ? coverRadius({ shape: 'SQUARE', ...(sides as any) }) : +b.radiusM || 150 };
}

const officeData = (b: any) => ({ name: b.name, address: b.address, timezone: b.timezone, active: b.active, ...detectionData(b) });

@Kind('admin') @Controller('offices')
export class OfficesController {
  constructor(private prisma: PrismaService) {}

  private check(u: Principal, id: string) { if (u.kind === 'admin' && u.officeIds && !u.officeIds.includes(id)) throw new ForbiddenException(); }

  @Get()
  list(@User() u: Principal) {
    return this.prisma.office.findMany({ where: u.kind === 'admin' && u.officeIds ? { id: { in: u.officeIds } } : {}, include: { geofence: true, wifis: { orderBy: { createdAt: 'asc' } }, shifts: true, _count: { select: { employees: true } } }, orderBy: { name: 'asc' } });
  }

  @Post()
  async create(@User() u: Principal, @Body() b: any) {
    const o = await this.prisma.office.create({ data: { ...officeData(b), geofence: { create: geoData(b) } }, include: { geofence: true } });
    if (b.employeeIds?.length) await this.prisma.employee.updateMany({ where: { id: { in: b.employeeIds } }, data: { officeId: o.id } });
    await audit(this.prisma, u, 'office.create', o.id);
    return o;
  }

  @Patch(':id')
  async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    this.check(u, id);
    const o = await this.prisma.office.update({
      where: { id }, data: { ...officeData(b),
        geofence: b.latitude !== undefined ? { upsert: { create: geoData(b), update: geoData(b) } } : undefined },
      include: { geofence: true },
    });
    if (b.employeeIds) await this.prisma.employee.updateMany({ where: { id: { in: b.employeeIds } }, data: { officeId: id } });
    await audit(this.prisma, u, 'office.update', id, b);
    return o;
  }

  /** The admin's own public IP: "add the network I'm on now" while sitting in the office. */
  @Get('my-ip')
  myIp(@Req() req: Request) { return { ip: clientIp(req) }; }

  /** Office WiFi: needs a router ID (Android) and/or the office public IP (Android + web app). */
  @Post(':id/wifi')
  async addWifi(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    this.check(u, id);
    const bssid = b.bssid ? normBssid(b.bssid) : null;
    if (b.bssid && !bssid) throw new BadRequestException('Router ID must look like aa:bb:cc:dd:ee:ff');
    const publicIp = b.publicIp ? String(b.publicIp).trim() : null;
    if (publicIp && !isIP(publicIp)) throw new BadRequestException('Public IP is not a valid IP address');
    if (!bssid && !publicIp) throw new BadRequestException('Enter the router ID or the public IP');
    const w = await this.prisma.officeWifi.create({ data: { officeId: id, label: String(b.label || b.ssid || 'Office WiFi').slice(0, 80), ssid: b.ssid ? String(b.ssid).slice(0, 64) : null, bssid, publicIp } });
    await audit(this.prisma, u, 'office.wifi.add', id, { label: w.label });
    return w;
  }

  /** WiFi seen by employees' phones inside the office area (last 30 days), not yet added. */
  @Get(':id/wifi/seen')
  async seenWifi(@User() u: Principal, @Param('id') id: string) {
    this.check(u, id);
    const [seen, added] = await Promise.all([
      this.prisma.wifiSighting.findMany({ where: { officeId: id, seenAt: { gte: new Date(Date.now() - 30 * 864e5) } }, orderBy: { seenAt: 'desc' }, take: 50 }),
      this.prisma.officeWifi.findMany({ where: { officeId: id }, select: { bssid: true, publicIp: true } }),
    ]);
    const names = new Map((await this.prisma.employee.findMany({ where: { id: { in: seen.map(s => s.employeeId!).filter(Boolean) } }, select: { id: true, name: true } })).map(e => [e.id, e.name]));
    return seen.filter(s => !added.some(a => (s.bssid && a.bssid === s.bssid) || (!s.bssid && s.publicIp && a.publicIp === s.publicIp)))
      .map(s => ({ ...s, employeeName: s.employeeId ? names.get(s.employeeId) : null }));
  }

  @Delete(':id/wifi/:wifiId')
  async removeWifi(@User() u: Principal, @Param('id') id: string, @Param('wifiId') wifiId: string) {
    this.check(u, id);
    await this.prisma.officeWifi.deleteMany({ where: { id: wifiId, officeId: id } });
    await audit(this.prisma, u, 'office.wifi.remove', id, { wifiId });
    return { ok: true };
  }

  /** Deletes the office. Employees and shifts are unassigned; past attendance stays (without office). */
  @Delete(':id')
  async remove(@User() u: Principal, @Param('id') id: string) {
    this.check(u, id);
    await this.prisma.$transaction([
      this.prisma.employee.updateMany({ where: { officeId: id }, data: { officeId: null } }),
      this.prisma.shift.updateMany({ where: { officeId: id }, data: { officeId: null } }),
      this.prisma.attendanceRecord.updateMany({ where: { officeId: id }, data: { officeId: null } }),
      this.prisma.office.delete({ where: { id } }),
    ]);
    await audit(this.prisma, u, 'office.delete', id);
    return { ok: true };
  }
}

@Kind('admin') @Controller('shifts')
export class ShiftsController {
  constructor(private prisma: PrismaService) {}
  private fields = ['name', 'officeId', 'officeOpen', 'officeClose', 'startTime', 'endTime', 'graceMinutes', 'lateAfterMinutes', 'breakMinutes', 'minWorkMinutes', 'halfDayMinutes', 'overtimeAfterMin', 'weeklyOffDays', 'exitDelayMinutes', 'breakPaid', 'maxExitMinutes', 'maxExitsPerDay', 'checkoutSelfie', 'allowManual', 'verifyMethod', 'autoArrivalTime'];
  private pick(b: any) { return { ...Object.fromEntries(Object.entries(b).filter(([k]) => this.fields.includes(k))), ...detectionData(b) } as any; }
  @Get() list() { return this.prisma.shift.findMany({ include: { office: { select: { name: true } }, _count: { select: { employees: true } } }, orderBy: { name: 'asc' } }); }
  @Post() async create(@User() u: Principal, @Body() b: any) { const s = await this.prisma.shift.create({ data: this.pick(b) }); await audit(this.prisma, u, 'shift.create', s.id); return s; }
  @Patch(':id') async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) { const s = await this.prisma.shift.update({ where: { id }, data: this.pick(b) }); await audit(this.prisma, u, 'shift.update', id, b); return s; }
  @Delete(':id') async remove(@User() u: Principal, @Param('id') id: string) {
    await this.prisma.employee.updateMany({ where: { shiftId: id }, data: { shiftId: null } });
    await this.prisma.shift.delete({ where: { id } }); await audit(this.prisma, u, 'shift.delete', id); return { ok: true };
  }
}
