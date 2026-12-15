import { Body, Controller, Delete, Get, Param, Patch, Post, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User } from '../common/auth.guard';
import { audit } from '../common/audit';
import { coverRadius } from '../common/zone';

/** Circle (radius) or square drawn on the building (metres from the centre to each side, at least 5 m). */
function geoData(b: any) {
  const square = b.shape === 'SQUARE';
  const m = (v: any) => Math.max(5, Math.min(2000, +v || 20));
  const sides = square ? { northM: m(b.northM), southM: m(b.southM), eastM: m(b.eastM), westM: m(b.westM) } : { northM: null, southM: null, eastM: null, westM: null };
  return { latitude: +b.latitude, longitude: +b.longitude, shape: square ? 'SQUARE' : 'CIRCLE', ...sides, rotationDeg: square ? ((+b.rotationDeg || 0) % 360) : 0,
    radiusM: square ? coverRadius({ shape: 'SQUARE', ...(sides as any) }) : +b.radiusM || 150 };
}

const officeData = (b: any) => ({ name: b.name, address: b.address, timezone: b.timezone, active: b.active });

@Kind('admin') @Controller('offices')
export class OfficesController {
  constructor(private prisma: PrismaService) {}

  private check(u: Principal, id: string) { if (u.kind === 'admin' && u.officeIds && !u.officeIds.includes(id)) throw new ForbiddenException(); }

  @Get()
  list(@User() u: Principal) {
    return this.prisma.office.findMany({ where: u.kind === 'admin' && u.officeIds ? { id: { in: u.officeIds } } : {}, include: { geofence: true, shifts: true, _count: { select: { employees: true } } }, orderBy: { name: 'asc' } });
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
  private fields = ['name', 'officeId', 'officeOpen', 'officeClose', 'startTime', 'endTime', 'graceMinutes', 'lateAfterMinutes', 'breakMinutes', 'minWorkMinutes', 'halfDayMinutes', 'overtimeAfterMin', 'weeklyOffDays', 'exitDelayMinutes', 'checkoutSelfie', 'allowManual', 'verifyMethod', 'autoArrivalTime'];
  private pick(b: any) { return Object.fromEntries(Object.entries(b).filter(([k]) => this.fields.includes(k))) as any; }
  @Get() list() { return this.prisma.shift.findMany({ include: { office: { select: { name: true } }, _count: { select: { employees: true } } }, orderBy: { name: 'asc' } }); }
  @Post() async create(@User() u: Principal, @Body() b: any) { const s = await this.prisma.shift.create({ data: this.pick(b) }); await audit(this.prisma, u, 'shift.create', s.id); return s; }
  @Patch(':id') async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) { const s = await this.prisma.shift.update({ where: { id }, data: this.pick(b) }); await audit(this.prisma, u, 'shift.update', id, b); return s; }
  @Delete(':id') async remove(@User() u: Principal, @Param('id') id: string) {
    await this.prisma.employee.updateMany({ where: { shiftId: id }, data: { shiftId: null } });
    await this.prisma.shift.delete({ where: { id } }); await audit(this.prisma, u, 'shift.delete', id); return { ok: true };
  }
}
