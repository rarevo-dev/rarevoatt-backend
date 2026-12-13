import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { promises as fs } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { AttendanceStatus, EventType, VerifyStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { dateOnly, haversineM, hm, localParts } from '../common/time';

export const UPLOAD_DIR = process.env.UPLOAD_DIR || path.resolve('uploads');

export interface PunchInput {
  type: EventType; latitude?: number; longitude?: number; clientId?: string; source?: 'app' | 'geofence' | 'manual';
  photo?: Express.Multer.File; at?: Date; manualBy?: string;
  method?: 'selfie' | 'biometric'; arrivedAt?: Date;
}

@Injectable()
export class AttendanceService {
  constructor(private prisma: PrismaService, private notify: NotificationsService) {}

  private async employee(id: string) {
    const e = await this.prisma.employee.findUnique({ where: { id }, include: { office: { include: { geofence: true } }, shift: true } });
    if (!e) throw new NotFoundException();
    return e;
  }

  /** Records a check-in / check-out (and break) event. Idempotent on clientId. */
  async punch(employeeId: string, inp: PunchInput) {
    if (inp.clientId) {
      const dup = await this.prisma.attendanceEvent.findUnique({ where: { clientId: inp.clientId }, include: { record: true } });
      if (dup) return { duplicate: true, record: dup.record, event: dup };
    }
    const e = await this.employee(employeeId);
    if (!e.office?.geofence) throw new BadRequestException('No office location assigned. Contact your admin.');
    const shift = e.shift;
    const tz = e.office.timezone;
    let now = inp.at || new Date();
    // Auto arrival time: use the moment the phone entered the office (max 3h ago) as the check-in time.
    if (inp.type === 'CHECK_IN' && inp.arrivedAt && (shift?.autoArrivalTime ?? true)) {
      const age = Date.now() - +inp.arrivedAt;
      if (age > 0 && age < 3 * 3600e3) now = inp.arrivedAt;
    }
    const local = localParts(now, tz);
    const date = dateOnly(local.date);

    // Location verification
    let verify: VerifyStatus = VerifyStatus.MANUAL;
    let distanceM: number | null = null;
    if (inp.source !== 'manual') {
      if (inp.latitude == null || inp.longitude == null) throw new BadRequestException('Location is required');
      distanceM = haversineM(inp.latitude, inp.longitude, e.office.geofence.latitude, e.office.geofence.longitude);
      verify = distanceM <= e.office.geofence.radiusM ? VerifyStatus.VERIFIED : VerifyStatus.OUTSIDE_RADIUS;
      // Verification: selfie, phone fingerprint/face, or either (per shift)
      const vm = shift?.verifyMethod || 'EITHER';
      const needsVerify = inp.type === 'CHECK_IN' || (inp.type === 'CHECK_OUT' && shift?.checkoutSelfie);
      if (needsVerify) {
        const method = inp.photo ? 'selfie' : inp.method;
        if (vm === 'SELFIE' && method !== 'selfie') throw new BadRequestException('A selfie is required');
        if (vm === 'BIOMETRIC' && method !== 'biometric') throw new BadRequestException('Fingerprint or face confirmation is required');
        if (vm === 'EITHER' && !method) throw new BadRequestException('Confirm with fingerprint, face or a selfie');
        inp.method = method as any;
      }
      if (verify === VerifyStatus.OUTSIDE_RADIUS) {
        await this.notify.toAdmins('verification_failed', 'Attendance verification failed', `${e.name} (${e.employeeCode}) tried to ${inp.type === 'CHECK_IN' ? 'check in' : 'check out'} ${Math.round(distanceM)} m from ${e.office.name}.`);
        throw new BadRequestException(`You are ${Math.round(distanceM)} m from the office. You must be within ${e.office.geofence.radiusM} m.`);
      }
    }

    let record = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (inp.type === 'CHECK_IN') {
      if (record?.checkIn) throw new ConflictException('Already checked in today');
      const start = shift ? hm(shift.startTime) : 9 * 60 + 30;
      const lateBy = local.minutes - (start + (shift?.graceMinutes ?? 10));
      const lateMinutes = lateBy > 0 ? local.minutes - start : 0;
      record = await this.prisma.attendanceRecord.upsert({
        where: { employeeId_date: { employeeId, date } },
        create: { employeeId, officeId: e.officeId, date, checkIn: now, status: AttendanceStatus.WORKING, lateMinutes, verifyStatus: verify },
        update: { checkIn: now, status: AttendanceStatus.WORKING, lateMinutes, verifyStatus: verify, officeId: e.officeId },
      });
    } else {
      if (!record?.checkIn) throw new ConflictException('You have not checked in today');
      if (inp.type === 'CHECK_OUT' && record.checkOut) throw new ConflictException('Already checked out today');
    }

    const event = await this.prisma.attendanceEvent.create({
      data: { recordId: record.id, employeeId, type: inp.type, at: now, method: inp.source === 'manual' ? 'manual' : inp.method, arrivedAt: inp.arrivedAt, latitude: inp.latitude, longitude: inp.longitude, distanceM, verify, source: inp.source || 'app', clientId: inp.clientId },
    });
    if (inp.photo) await this.savePhoto(event.id, inp.photo);

    if (inp.type === 'CHECK_OUT') record = await this.finalize(record.id, now);

    const label = { CHECK_IN: 'checked in', CHECK_OUT: 'checked out', BREAK_START: 'started a break', BREAK_END: 'ended a break' }[inp.type];
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(now);
    this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type: inp.type, at: now, record });
    if (inp.type === 'CHECK_IN' || inp.type === 'CHECK_OUT') {
      await this.notify.toAdmins(inp.type === 'CHECK_IN' ? 'checked_in' : 'checked_out', `${e.name} ${label}`, `${e.employeeCode} ${label} at ${time}${inp.photo ? ' with a selfie' : ''}.`);
      await this.notify.toEmployee(employeeId, inp.type === 'CHECK_IN' ? 'checkin_success' : 'checkout_success', inp.type === 'CHECK_IN' ? 'Check-in successful' : 'Check-out successful', `Recorded at ${time}.`);
    }
    if (inp.type === 'CHECK_IN' && record.lateMinutes > 0) await this.notify.toAdmins('late', `${e.name} arrived late`, `${record.lateMinutes} min late.`);
    return { record, event };
  }

  /** Recompute working/break minutes and final status from the day's events. */
  async finalize(recordId: string, checkOut: Date) {
    const r = await this.prisma.attendanceRecord.findUniqueOrThrow({ where: { id: recordId }, include: { events: { orderBy: { at: 'asc' } }, employee: { include: { shift: true } } } });
    let breakMs = 0, bStart: Date | null = null;
    for (const ev of r.events) {
      if (ev.type === 'BREAK_START') bStart = ev.at;
      if (ev.type === 'BREAK_END' && bStart) { breakMs += +ev.at - +bStart; bStart = null; }
    }
    if (bStart) breakMs += +checkOut - +bStart;
    const s = r.employee.shift;
    const breakMinutes = Math.round(breakMs / 60000);
    const workMinutes = Math.max(0, Math.round((+checkOut - +r.checkIn!) / 60000) - breakMinutes);
    let status: AttendanceStatus = r.lateMinutes > 0 ? 'LATE' : 'PRESENT';
    if (workMinutes < (s?.halfDayMinutes ?? 240)) status = 'HALF_DAY';
    const overtimeMin = Math.max(0, workMinutes - (s?.overtimeAfterMin ?? 540));
    return this.prisma.attendanceRecord.update({ where: { id: recordId }, data: { checkOut, workMinutes, breakMinutes, overtimeMin, status } });
  }

  private async savePhoto(eventId: string, f: Express.Multer.File) {
    if (!/^image\/(jpeg|png|webp)$/.test(f.mimetype)) throw new BadRequestException('Photo must be an image');
    const rel = path.join('photos', new Date().toISOString().slice(0, 7), `${randomUUID()}.jpg`);
    await fs.mkdir(path.dirname(path.join(UPLOAD_DIR, rel)), { recursive: true });
    await fs.writeFile(path.join(UPLOAD_DIR, rel), f.buffer);
    const days = await this.retentionDays();
    await this.prisma.attendancePhoto.create({ data: { eventId, path: rel, expiresAt: days > 0 ? new Date(Date.now() + days * 864e5) : null } });
  }

  async retentionDays() {
    const s = await this.prisma.setting.findUnique({ where: { key: 'photoRetentionDays' } });
    return Number(s?.value ?? process.env.PHOTO_RETENTION_DAYS ?? 90);
  }

  /** Daily: delete expired selfies (records stay). */
  @Cron('0 3 * * *')
  async purgePhotos() {
    const expired = await this.prisma.attendancePhoto.findMany({ where: { deleted: false, expiresAt: { lt: new Date() } } });
    for (const p of expired) {
      await fs.unlink(path.join(UPLOAD_DIR, p.path)).catch(() => {});
      await this.prisma.attendancePhoto.update({ where: { id: p.id }, data: { deleted: true } });
    }
  }

  /** Every 15 min: mark absences after shift end and remind about missing check-ins/outs. */
  @Cron('*/15 * * * *')
  async sweep() {
    const emps = await this.prisma.employee.findMany({ where: { active: true, officeId: { not: null } }, include: { office: true, shift: true } });
    for (const e of emps) {
      const tz = e.office!.timezone, l = localParts(new Date(), tz), date = dateOnly(l.date);
      const s = e.shift; if (!s || s.weeklyOffDays.includes(l.dow)) continue;
      const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: e.id, date } } });
      const holiday = await this.prisma.holiday.findUnique({ where: { date } });
      if (holiday) { if (!rec) await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: 'HOLIDAY' } }); continue; }
      const leave = await this.prisma.leaveRequest.findFirst({ where: { employeeId: e.id, status: 'APPROVED', fromDate: { lte: date }, toDate: { gte: date } } });
      if (leave) { if (!rec) await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: 'LEAVE' } }); continue; }
      const start = hm(s.startTime), end = hm(s.endTime);
      if (!rec && l.minutes >= start + s.lateAfterMinutes + 60 && l.minutes < start + s.lateAfterMinutes + 75)
        await this.notify.toAdmins('no_attendance', `${e.name} has not recorded attendance`, `${e.employeeCode} has not checked in today.`);
      if (!rec && l.minutes >= end + 60)
        await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: 'ABSENT' } });
      if (rec?.checkIn && !rec.checkOut && l.minutes >= end + 30 && l.minutes < end + 45)
        await this.notify.toEmployee(e.id, 'checkout_reminder', 'Check-out reminder', 'Your shift has ended. Remember to check out.');
    }
  }
}
