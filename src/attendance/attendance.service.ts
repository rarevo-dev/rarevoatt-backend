import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { promises as fs } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { AttendanceStatus, EventType, VerifyStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { dateOnly, haversineM, hm, localParts, zonedTime } from '../common/time';

export const UPLOAD_DIR = process.env.UPLOAD_DIR || path.resolve('uploads');

export interface PunchInput {
  type: EventType; latitude?: number; longitude?: number; clientId?: string; source?: 'app' | 'geofence' | 'manual';
  photo?: Express.Multer.File; at?: Date; manualBy?: string;
  method?: 'selfie' | 'biometric'; arrivedAt?: Date;
  /** Captured without internet and sent later; `at` is the (clock-corrected) capture time. */
  offline?: boolean;
}

export type PresenceStage = 'ARRIVED' | 'VERIFYING' | 'CANCELLED' | 'LEFT';
export interface PresenceInput { stage: PresenceStage; at: Date; latitude?: number; longitude?: number; method?: 'selfie' | 'biometric'; offline?: boolean }

/** Max age of an offline punch/arrival the server still accepts. */
export const OFFLINE_MAX_MS = 36 * 3600e3;
/** Max gap between arriving at the office and confirming check-in for the arrival time to be used. */
const ARRIVAL_MAX_MS = 3 * 3600e3;
/** Arrival time sent inside a punch by app versions before presence tracking: trusted only this far back. */
const LEGACY_ARRIVAL_MAX_MS = 30 * 60e3;

/**
 * Converts a time read from the phone's clock to server time. The phone sends its clock reading at send time
 * (deviceNow); the difference to the server clock is the phone's clock error, so a wrong phone clock can't shift times.
 */
export function deviceTime(captured: Date, deviceNow?: Date, serverNow = new Date()) {
  if (!deviceNow || isNaN(+deviceNow)) return captured;
  return new Date(+captured + (+serverNow - +deviceNow));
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
      // Same id from the same employee = the phone retried; from someone else = refuse (never reveal their record).
      if (dup && dup.employeeId === employeeId) return { duplicate: true, record: dup.record, event: dup };
      if (dup) throw new ConflictException('Duplicate attendance id');
    }
    const e = await this.employee(employeeId);
    if (!e.office?.geofence) throw new BadRequestException('No office location assigned. Contact your admin.');
    const shift = e.shift;
    const tz = e.office.timezone;
    if (inp.offline && inp.at) {
      const age = Date.now() - +inp.at;
      if (age > OFFLINE_MAX_MS) throw new BadRequestException('This offline attendance is too old to sync. Ask your admin to add it.');
      if (age < -2 * 60e3) throw new BadRequestException('Attendance time is in the future. Check the phone date and time.');
      if (age < 0) inp.at = new Date();
    }
    const punchAt = inp.at || new Date();
    let now = punchAt;
    const punchDate = dateOnly(localParts(punchAt, tz).date);
    // Auto arrival time: use the moment the phone entered the office as the check-in time.
    // Prefer the arrival the server recorded (reported when it happened); old app versions send it with the punch.
    let presence = inp.type === 'CHECK_IN' ? await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId, date: punchDate } } }) : null;
    if (inp.type === 'CHECK_IN' && inp.source !== 'manual' && (shift?.autoArrivalTime ?? true)) {
      const recorded = presence && presence.stage !== 'LEFT' && this.arrivalAtOffice(presence.distanceM, e.office.geofence.radiusM);
      const arrival = recorded ? presence!.arrivedAt : inp.arrivedAt;
      const maxAge = recorded ? ARRIVAL_MAX_MS : LEGACY_ARRIVAL_MAX_MS;
      const age = arrival ? +punchAt - +arrival : -1;
      if (arrival && age > 0 && age < maxAge) now = arrival;
    }
    const local = localParts(now, tz);
    const date = dateOnly(local.date);

    // Automatic check-out: the phone left the office area after the shift ended. No fingerprint/selfie,
    // and the phone is just outside the area by definition.
    const auto = inp.type === 'CHECK_OUT' && inp.source === 'geofence';
    if (auto) {
      const end = shift ? hm(shift.endTime) : 18 * 60 + 30, start = shift ? hm(shift.startTime) : 9 * 60 + 30;
      const overnight = end <= start;
      if (!overnight && local.minutes < end) throw new BadRequestException('Automatic check-out is only allowed after the shift ends');
    }

    // Location verification
    let verify: VerifyStatus = VerifyStatus.MANUAL;
    let distanceM: number | null = null;
    if (inp.source !== 'manual') {
      if (inp.latitude == null || inp.longitude == null) throw new BadRequestException('Location is required');
      distanceM = haversineM(inp.latitude, inp.longitude, e.office.geofence.latitude, e.office.geofence.longitude);
      verify = distanceM <= e.office.geofence.radiusM ? VerifyStatus.VERIFIED : VerifyStatus.OUTSIDE_RADIUS;
      if (auto) verify = distanceM <= e.office.geofence.radiusM + 1000 ? VerifyStatus.VERIFIED : VerifyStatus.OUTSIDE_RADIUS;
      // Verification: selfie, phone fingerprint/face, or either (per shift)
      const vm = shift?.verifyMethod || 'EITHER';
      const needsVerify = !auto && (inp.type === 'CHECK_IN' || (inp.type === 'CHECK_OUT' && shift?.checkoutSelfie));
      if (needsVerify) {
        const method = inp.photo ? 'selfie' : inp.method;
        if (vm === 'SELFIE' && method !== 'selfie') throw new BadRequestException('A selfie is required');
        if (vm === 'BIOMETRIC' && method !== 'biometric') throw new BadRequestException('Fingerprint or face confirmation is required');
        if (vm === 'EITHER' && !method) throw new BadRequestException('Confirm with fingerprint, face or a selfie');
        inp.method = method as any;
      }
      if (verify === VerifyStatus.OUTSIDE_RADIUS && !auto) {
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
      data: { recordId: record.id, employeeId, type: inp.type, at: now, method: inp.source === 'manual' ? 'manual' : auto ? 'auto' : inp.method, arrivedAt: now !== punchAt ? now : inp.arrivedAt, latitude: inp.latitude, longitude: inp.longitude, distanceM, verify, source: inp.source || 'app', clientId: inp.clientId, offline: !!inp.offline },
    });
    if (inp.photo) await this.savePhoto(event.id, inp.photo);

    if (inp.type === 'CHECK_IN') {
      presence = await this.prisma.presence.upsert({
        where: { employeeId_date: { employeeId, date } },
        create: { employeeId, date, stage: 'CHECKED_IN', arrivedAt: now, stageAt: punchAt, latitude: inp.latitude, longitude: inp.longitude, distanceM, offline: !!inp.offline },
        update: { stage: 'CHECKED_IN', method: null, stageAt: punchAt },
      });
    }
    if (inp.type === 'CHECK_OUT') record = await this.finalize(record.id, punchAt);

    const label = { CHECK_IN: 'checked in', CHECK_OUT: auto ? 'was checked out automatically (left the office)' : 'checked out', BREAK_START: 'started a break', BREAK_END: 'ended a break' }[inp.type];
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(now);
    this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type: inp.type, at: now, record });
    if (inp.type === 'CHECK_IN' || inp.type === 'CHECK_OUT') {
      await this.notify.toAdmins(inp.type === 'CHECK_IN' ? 'checked_in' : 'checked_out', `${e.name} ${label}`, `${e.employeeCode} ${label} at ${time}${inp.photo ? ' with a selfie' : ''}${inp.offline ? ' (no internet then, synced now)' : ''}.`);
      await this.notify.toEmployee(employeeId, inp.type === 'CHECK_IN' ? 'checkin_success' : 'checkout_success', inp.type === 'CHECK_IN' ? 'Check-in successful' : auto ? 'Checked out automatically' : 'Check-out successful', auto ? `You left the office after your shift. Check-out recorded at ${time}.` : `Recorded at ${time}.`);
    }
    if (inp.type === 'CHECK_IN' && record.lateMinutes > 0) await this.notify.toAdmins('late', `${e.name} arrived late`, `${record.lateMinutes} min late.`);
    return { record, event };
  }

  /** An arrival counts only with a location near the office (OS geofences are 100 m minimum, plus GPS drift). */
  private arrivalAtOffice(distanceM: number | null | undefined, radiusM: number) {
    return distanceM != null && distanceM <= Math.max(radiusM, 100) + 100;
  }

  /**
   * Tracks where the employee is before check-in so the dashboard can show it live:
   * ARRIVED (phone entered the office area), VERIFYING (fingerprint/selfie screen open),
   * CANCELLED (back to ARRIVED), LEFT (went out without checking in). Ignored once checked in.
   */
  async presence(employeeId: string, inp: PresenceInput) {
    const e = await this.employee(employeeId);
    if (!e.office) throw new BadRequestException('No office assigned');
    const age = Date.now() - +inp.at;
    if (isNaN(age)) throw new BadRequestException('Invalid time');
    if (age > OFFLINE_MAX_MS) throw new BadRequestException('Too old to sync');
    if (age < -2 * 60e3) throw new BadRequestException('Time is in the future. Check the phone date and time.');
    if (age < 0) inp.at = new Date();
    const date = dateOnly(localParts(inp.at, e.office.timezone).date);
    const geo = e.office.geofence;
    const distanceM = geo && inp.latitude != null && inp.longitude != null ? haversineM(inp.latitude, inp.longitude, geo.latitude, geo.longitude) : null;
    const where = { employeeId_date: { employeeId, date } };
    const cur = await this.prisma.presence.findUnique({ where });
    if (cur?.stage === 'CHECKED_IN') return { presence: cur, changed: false };
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (rec?.checkIn) return { presence: cur, changed: false };

    const loc = { latitude: inp.latitude, longitude: inp.longitude, distanceM };
    // A newer location only replaces the stored one if it is better (closer, or the first one).
    const betterLoc = (c: typeof cur) => distanceM != null && (c?.distanceM == null || distanceM < c.distanceM) ? loc : {};
    let presence = cur;
    switch (inp.stage) {
      case 'ARRIVED':
        if (!cur) presence = await this.prisma.presence.create({ data: { employeeId, date, stage: 'ARRIVED', arrivedAt: inp.at, stageAt: inp.at, offline: !!inp.offline, ...loc } });
        else if (cur.stage === 'LEFT') presence = await this.prisma.presence.update({ where, data: { stage: 'ARRIVED', arrivedAt: inp.at, stageAt: inp.at, leftAt: null, method: null, offline: !!inp.offline, ...loc } });
        else if (+inp.at < +cur.arrivedAt) presence = await this.prisma.presence.update({ where, data: { arrivedAt: inp.at, ...loc } }); // earlier arrival synced late
        else if (cur.distanceM == null && distanceM != null) presence = await this.prisma.presence.update({ where, data: loc });
        else return { presence: cur, changed: false };
        break;
      case 'VERIFYING':
        presence = cur
          ? await this.prisma.presence.update({ where, data: { stage: 'VERIFYING', method: inp.method, stageAt: inp.at, leftAt: null, ...(cur.stage === 'LEFT' ? { arrivedAt: inp.at, ...loc } : betterLoc(cur)) } })
          : await this.prisma.presence.create({ data: { employeeId, date, stage: 'VERIFYING', method: inp.method, arrivedAt: inp.at, stageAt: inp.at, offline: !!inp.offline, ...loc } });
        break;
      case 'CANCELLED':
        if (cur?.stage !== 'VERIFYING') return { presence: cur, changed: false };
        presence = await this.prisma.presence.update({ where, data: { stage: 'ARRIVED', method: null, stageAt: inp.at } });
        break;
      case 'LEFT':
        if (!cur || cur.stage === 'LEFT') return { presence: cur, changed: false };
        presence = await this.prisma.presence.update({ where, data: { stage: 'LEFT', leftAt: inp.at, method: null, stageAt: inp.at } });
        break;
      default:
        throw new BadRequestException('Unknown stage');
    }
    this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type: 'PRESENCE', stage: presence!.stage, at: inp.at });
    return { presence, changed: true };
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

  /**
   * Closes days where someone checked in but never checked out (and the phone never reported leaving):
   * once the shift end is more than `autoCheckoutAfterMinutes` (setting, default 180) in the past, the day is
   * checked out at the shift end, or at the last recorded event if that is later.
   */
  async autoClose(now = new Date()) {
    const s = await this.prisma.setting.findUnique({ where: { key: 'autoCheckoutAfterMinutes' } });
    const after = Number(s?.value ?? 180);
    if (!(after >= 0)) return 0;
    const open = await this.prisma.attendanceRecord.findMany({
      where: { checkIn: { not: null }, checkOut: null },
      include: { events: { orderBy: { at: 'desc' }, take: 1 }, employee: { include: { shift: true, office: true } } },
    });
    let closed = 0;
    for (const r of open) {
      const sh = r.employee.shift, tz = r.employee.office?.timezone || 'Asia/Kolkata';
      const start = sh ? hm(sh.startTime) : 9 * 60 + 30;
      let end = sh ? hm(sh.endTime) : 18 * 60 + 30;
      if (end <= start) end += 1440; // overnight shift ends the next day
      const shiftEnd = zonedTime(r.date.toISOString().slice(0, 10), end, tz);
      if (+now < +shiftEnd + after * 60e3) continue;
      const last = r.events[0]?.at;
      const at = last && +last > +shiftEnd ? last : shiftEnd;
      await this.prisma.attendanceEvent.create({ data: { recordId: r.id, employeeId: r.employeeId, type: 'CHECK_OUT', at, verify: VerifyStatus.MANUAL, source: 'system', method: 'auto' } });
      const rec = await this.finalize(r.id, at);
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(at);
      await this.notify.toEmployee(r.employeeId, 'auto_checkout', 'Checked out automatically', `You did not check out. Your day was closed at ${time}.`);
      await this.notify.toAdmins('auto_checkout', `${r.employee.name} was checked out automatically`, `${r.employee.employeeCode} did not check out; closed at ${time}.`);
      this.notify.emitAdmins('attendance', { employeeId: r.employeeId, type: 'CHECK_OUT', at, record: rec });
      closed++;
    }
    return closed;
  }

  /** Every 15 min: mark absences after shift end, remind about missing check-ins/outs, close forgotten check-outs. */
  @Cron('*/15 * * * *')
  async sweep() {
    await this.autoClose().catch(err => console.error('autoClose failed', err));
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
      // Web app users can't get reminders scheduled on the phone: send "time to check in" at shift start.
      if (!rec && l.minutes >= start && l.minutes < start + 15) {
        const web = await this.prisma.deviceRegistration.count({ where: { employeeId: e.id, active: true, platform: 'WEB' } });
        const sent = web && await this.prisma.notification.count({ where: { employeeId: e.id, type: 'shift_start', createdAt: { gte: new Date(Date.now() - 12 * 3600e3) } } });
        if (web && !sent) await this.notify.toEmployee(e.id, 'shift_start', 'Time to check in', `Your shift starts at ${s.startTime}. Open RarevoAtt to check in.`);
      }
      if (!rec && l.minutes >= start + s.lateAfterMinutes + 60 && l.minutes < start + s.lateAfterMinutes + 75)
        await this.notify.toAdmins('no_attendance', `${e.name} has not recorded attendance`, `${e.employeeCode} has not checked in today.`);
      if (!rec && l.minutes >= end + 60)
        await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: 'ABSENT' } });
      if (rec?.checkIn && !rec.checkOut && l.minutes >= end + 30 && l.minutes < end + 45)
        await this.notify.toEmployee(e.id, 'checkout_reminder', 'Check-out reminder', 'Your shift has ended. Remember to check out.');
    }
  }
}
