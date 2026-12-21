import { BadRequestException, ConflictException, Injectable, NotFoundException, OnApplicationBootstrap } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { promises as fs } from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { AttendanceStatus, EventType, VerifyStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { dateOnly, haversineM, hm, localParts, shiftTimes, workDay, zonedTime } from '../common/time';
import { inZone, outsideBy } from '../common/zone';
import { normBssid, wifiMatch } from '../common/wifi';
import { LeaveService } from '../leave/leave.service';
import { audit } from '../common/audit';
import { breaksOf, confidenceOf, dayParts, liveStatus, resolveDetection, sessionsOf } from './detection';
import { afterShiftOf, beforeShiftOf, computeDay, forDay, leavePart, leaveSpan, loadRules, overFullDay, Rules, workingSpan, mergeRanges } from './rules';

/** 80 -> "1h 20m", 45 -> "45 min" */
const hmText = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`);

export const UPLOAD_DIR = process.env.UPLOAD_DIR || path.resolve('uploads');

export interface PunchInput {
  type: EventType; latitude?: number; longitude?: number; clientId?: string; source?: 'app' | 'geofence' | 'manual';
  photo?: Express.Multer.File; at?: Date; manualBy?: string;
  method?: 'selfie' | 'biometric'; arrivedAt?: Date;
  /** Office WiFi check: router ID from the Android app and the caller's public IP. */
  ssid?: string; bssid?: string; ip?: string | null;
  /** Captured without internet and sent later; `at` is the (clock-corrected) capture time. */
  offline?: boolean;
  accuracyM?: number; mocked?: boolean;
}

export type PresenceStage = 'ARRIVED' | 'VERIFYING' | 'CANCELLED' | 'LEFT';
export interface ZoneInput { at: Date; latitude?: number; longitude?: number; inside?: boolean; offline?: boolean; clientId?: string; bssid?: string; ip?: string | null; accuracyM?: number; mocked?: boolean; /** only the WiFi: no GPS fix indoors */ wifiOnly?: boolean; /** already waited for (confirmPending) */ confirmed?: 'sure' | 'unsure' }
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
export class AttendanceService implements OnApplicationBootstrap {
  constructor(private prisma: PrismaService, private notify: NotificationsService, private leave: LeaveService) {}

  private async employee(id: string) {
    const e = await this.prisma.employee.findUnique({ where: { id }, include: { office: { include: { geofence: true } }, shift: true } });
    if (!e) throw new NotFoundException();
    return e;
  }

  /** The approved work-from-home request covering this office-local date, if any. */
  wfhOn(employeeId: string, date: Date) {
    return this.prisma.leaveRequest.findFirst({ where: { employeeId, kind: 'WFH', status: 'APPROVED', OR: [{ dates: { has: date } }, { dates: { isEmpty: true }, fromDate: { lte: date }, toDate: { gte: date } }] } });
  }

  /** Approved leave for a part of this date (a half or some hours), as the fields of the day's record. */
  async partLeave(employeeId: string, date: Date) {
    const r = await this.prisma.leaveRequest.findFirst({ where: { employeeId, status: 'APPROVED', kind: { not: 'WFH' }, half: { not: null }, OR: [{ dates: { has: date } }, { dates: { isEmpty: true }, fromDate: { lte: date }, toDate: { gte: date } }] } });
    return { leaveHalf: r?.half ?? null, leaveWeight: r?.half ? r.weight ?? 0.5 : null, leaveFrom: r?.leaveFrom ?? null, leaveTo: r?.leaveTo ?? null };
  }

  /** Is the whole day approved leave? */
  async fullLeave(employeeId: string, date: Date) {
    return !!(await this.prisma.leaveRequest.findFirst({ where: { employeeId, status: 'APPROVED', kind: { not: 'WFH' }, half: null, OR: [{ dates: { has: date } }, { dates: { isEmpty: true }, fromDate: { lte: date }, toDate: { gte: date } }] } }));
  }

  /** A leave was approved or cancelled: lateness and the hours needed on that day are worked out again. */
  async applyLeave(employeeId: string, date: Date) {
    const r = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (!r) return;
    const e = await this.employee(employeeId), part = await this.partLeave(employeeId, date);
    const data: any = { ...part, needMinutes: null, leaveUsed: null };
    if (r.checkIn) {
      const { start } = workingSpan(shiftTimes(e.shift), part), at = workDay(r.checkIn, e.office?.timezone || 'Asia/Kolkata', e.shift).minutes;
      data.lateMinutes = data.arrivalLateMin = await this.lateBy(e, date, start, at);
    }
    await this.prisma.attendanceRecord.update({ where: { id: r.id }, data });
    if (r.checkIn && r.checkOut) await this.recompute(r.id);
  }

  /** Minutes late for a check-in at `at` (minutes of the day): without the time an approved client visit or the admin covers, 0 within the grace. */
  private async lateBy(e: { id: string; shift?: any; office?: any }, date: Date, start: number, at: number) {
    const grace = e.shift?.graceMinutes ?? 10;
    if (at - start <= grace) return 0;
    const tz = e.office?.timezone || 'Asia/Kolkata', day = date.toISOString().slice(0, 10), a = +zonedTime(day, start, tz), z = +zonedTime(day, at, tz);
    const [visits, marked] = await Promise.all([
      this.prisma.clientVisit.findMany({ where: { employeeId: e.id, date, status: 'APPROVED' } }),
      this.prisma.attendanceAdjustment.findMany({ where: { employeeId: e.id, record: { date } }, select: { fromAt: true, toAt: true } }), // time the admin counted as worked
    ]);
    const covered = mergeRanges([...visits, ...marked]).reduce((t, [x, y]) => t + Math.max(0, Math.min(y, z) - Math.max(x, a)), 0), late = at - start - Math.round(covered / 60e3);
    return late > grace ? late : 0;
  }

  /**
   * An approved client visit needs no check-in at the office: when it starts and they have not checked in, they are
   * checked in at its start, at the client. Coming to the office later goes on as usual (checked in again there); the
   * visit's end closes the day when they do not come. Also for a visit approved afterwards.
   */
  async visitCheckIn(employeeId: string, date: Date, now = new Date()) {
    const visits = await this.prisma.clientVisit.findMany({ where: { employeeId, date, status: 'APPROVED', fromAt: { lte: now } }, orderBy: { fromAt: 'asc' } });
    if (!visits.length) return false;
    const where = { employeeId_date: { employeeId, date } }, old = await this.prisma.attendanceRecord.findUnique({ where });
    if (old?.checkIn || old?.statusOverride) return false;
    // At the office already and only not confirmed yet: they check in there; the visit is counted by itself.
    const p = await this.prisma.presence.findUnique({ where });
    if (p && ['ARRIVED', 'VERIFYING'].includes(p.stage) && +p.arrivedAt <= +visits[0].fromAt) return false;
    const e = await this.employee(employeeId), tz = e.office?.timezone || 'Asia/Kolkata', at = visits[0].fromAt, part = await this.partLeave(employeeId, date);
    const work = (await this.needOn(employeeId, date, 2)) > 0 && !(await this.fullLeave(employeeId, date));
    const lateMinutes = work ? await this.lateBy(e, date, workingSpan(shiftTimes(e.shift), part).start, workDay(at, tz, e.shift).minutes) : 0;
    const data = { checkIn: at, checkOut: null, status: AttendanceStatus.WORKING, leaveDeduct: null, lateMinutes, arrivalLateMin: lateMinutes, ...part, verifyStatus: VerifyStatus.VERIFIED, wfh: false };
    const rec = await this.prisma.attendanceRecord.upsert({ where, create: { employeeId, officeId: e.officeId, date, ...data }, update: data });
    for (const type of ['CHECK_IN', 'BREAK_START'] as const) await this.prisma.attendanceEvent.create({ data: { recordId: rec.id, employeeId, type, at, verify: VerifyStatus.VERIFIED, source: type === 'CHECK_IN' ? 'system' : 'geofence', method: 'visit' } });
    await this.prisma.presence.updateMany({ where: { employeeId, date }, data: { stage: 'CHECKED_IN' } });
    const end = visits.reduce((t, v) => Math.max(t, +v.toAt), 0);
    if (+now >= end + 15 * 60e3) { // over already (approved afterwards): the day is closed at its end
      await this.prisma.attendanceEvent.create({ data: { recordId: rec.id, employeeId, type: 'CHECK_OUT', at: new Date(end), verify: VerifyStatus.MANUAL, source: 'system', method: 'visit_end' } });
      await this.finalize(rec.id, new Date(end));
    } else {
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(at);
      await this.notify.toEmployee(employeeId, 'visit_started', `Client visit started at ${time}`, `${visits[0].client}: no check-in needed, this time counts as work. Coming to the office checks you in there.`);
    }
    this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type: 'CHECK_IN', at });
    return true;
  }

  /** The visit that checked them in is not approved any more (or moved): the check-in is the arrival at the office, or gone. */
  private async undoVisitCheckIn(rec: { id: string; employeeId: string; date: Date; events: { id: string; type: string; at: Date; method: string | null }[] }) {
    const evs = rec.events, first = evs.find(x => x.type === 'CHECK_IN');
    if (first?.method !== 'visit') return false;
    const start = evs.find(x => x.type === 'BREAK_START' && x.method === 'visit' && +x.at === +first.at), back = evs.find(x => x.type === 'BREAK_END');
    if (back) {
      await this.prisma.attendanceEvent.update({ where: { id: first.id }, data: { at: back.at, method: 'auto' } });
      await this.prisma.attendanceEvent.deleteMany({ where: { id: { in: [start?.id, back.id].filter(Boolean) as string[] } } });
      await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data: { checkIn: back.at } });
      await this.applyLeave(rec.employeeId, rec.date);
    } else if (rec.date.toISOString().slice(0, 10) >= new Date(Date.now() + 330 * 6e4).toISOString().slice(0, 10)) await this.prisma.attendanceRecord.delete({ where: { id: rec.id } });
    else {
      await this.prisma.attendanceEvent.deleteMany({ where: { recordId: rec.id } });
      await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data: { checkIn: null, checkOut: null, workMinutes: 0, visitMinutes: 0, breakMinutes: 0, extraMinutes: 0, overtimeMin: 0, lateMinutes: 0, arrivalLateMin: 0, shortHours: false, needMinutes: null, leaveUsed: null, status: 'ABSENT', leaveDeduct: await this.leave.absenceDeduct(rec.employeeId, rec.date) } });
    }
    return true;
  }

  /** Every 5 min: approved visits that started for someone who has not checked in. */
  @Cron('*/5 * * * *')
  async startVisits(now = new Date()) {
    const list = await this.prisma.clientVisit.findMany({ where: { status: 'APPROVED', date: { gte: new Date(+now - 2 * 864e5) }, fromAt: { lte: now }, employee: { active: true } } });
    let n = 0;
    for (const v of list) if (await this.visitCheckIn(v.employeeId, v.date, now).catch(e => { console.error('visitCheckIn failed', e); return false; })) n++;
    return n;
  }

  /** One day in parts (worked, client visit, additional, leave, missing), for records and calendars. */
  partsOf(rec: { date: Date; checkIn: Date | null; checkOut: Date | null; workMinutes: number; leaveUsed?: number | null; status?: string; leaveHalf?: string | null; leaveWeight?: number | null; leaveFrom?: string | null; leaveTo?: string | null; needMinutes?: number | null; adjustments?: { fromAt: Date; toAt: Date }[]; events: any[] }, visits: { fromAt: Date; toAt: Date }[], shift: any, tz: string, minWorkMinutes: number, now = new Date()) {
    if (!rec.checkIn) return [];
    // Weekly off / holiday: no shift to fill, so nothing can be missing.
    if (rec.needMinutes === 0) return dayParts(sessionsOf(rec, rec.events, null, shift?.exitDelayMinutes ?? 15, now, visits), { start: rec.checkIn, end: rec.checkIn }, { short: false, graceMinutes: 10 });
    const day = rec.date.toISOString().slice(0, 10), t = shiftTimes(shift), at = (m: number) => zonedTime(day, m, tz), span = workingSpan(t, rec), off = leaveSpan(t, rec);
    const ss = sessionsOf(rec, rec.events, at(t.end), shift?.exitDelayMinutes ?? 15, now, visits);
    return dayParts(ss, { start: at(span.start), end: at(span.end) }, {
      late: rec.leaveUsed == null, breaks: breaksOf(rec.events, rec.checkOut || now), marked: rec.adjustments ?? [],
      leave: off && { from: at(off.start), to: at(off.end) },
      short: !!rec.checkOut && ['LATE', 'HALF_DAY'].includes(rec.status || '') && rec.workMinutes < forDay({ minWorkMinutes }, rec).minWorkMinutes, graceMinutes: Math.max(shift?.graceMinutes ?? 10, 10), until: now,
    });
  }

  /** Today, the shift has started and they have not come: late from the shift start until now. */
  async notHereYet(employeeId: string, day: string, now = new Date()) {
    const e = await this.employee(employeeId), tz = e.office?.timezone || 'Asia/Kolkata', l = workDay(now, tz, e.shift), date = dateOnly(day);
    if (l.date !== day || e.anywhereAccess || !(await this.needOn(employeeId, date, 480)) || (await this.fullLeave(employeeId, date)) || (await this.wfhOn(employeeId, date))) return [];
    if (e.joinedAt && localParts(e.joinedAt, tz).date > day) return [];
    const { start, end } = workingSpan(shiftTimes(e.shift), await this.partLeave(employeeId, date)), to = Math.min(l.minutes, end);
    return to - start > (e.shift?.graceMinutes ?? 10) ? [{ kind: 'LATE' as const, from: zonedTime(day, start, tz), to: zonedTime(day, to, tz), minutes: to - start }] : [];
  }

  /**
   * Days still running: checked in and not out, or additional hours going on. Their stored hours are from the last event,
   * so reports count them again up to now. Only the current working day: an old day without check-out is not guessed.
   */
  async liveDays(recs: { id: string; employeeId: string; date: Date; checkIn: Date | null; checkOut: Date | null; needMinutes?: number | null }[], now = new Date()) {
    const out = new Map<string, { workMinutes: number; breakMinutes: number; visitMinutes: number; extraMinutes: number; afterShift: number; beforeShift: number }>();
    const near = recs.filter(r => r.checkIn && +r.date >= +now - 2 * 864e5);
    await Promise.all(near.map(async r => {
      const events = await this.prisma.attendanceEvent.findMany({ where: { recordId: r.id }, orderBy: { at: 'asc' }, select: { type: true, at: true, source: true, method: true } });
      if (r.checkOut && events.filter(x => x.type.startsWith('EXTRA')).at(-1)?.type !== 'EXTRA_IN' && !(await this.prisma.clientVisit.findFirst({ where: { employeeId: r.employeeId, status: 'APPROVED', fromAt: { lte: now }, toAt: { gte: now } } }))) return;
      const e = await this.employee(r.employeeId);
      if (workDay(now, e.office?.timezone || 'Asia/Kolkata', e.shift).date !== r.date.toISOString().slice(0, 10)) return;
      const d = await this.dayNumbers({ ...r, events }, now);
      if (d) out.set(r.id, { workMinutes: d.workMinutes, breakMinutes: d.breakMinutes, visitMinutes: d.visitMinutes, extraMinutes: d.extraMinutes, afterShift: d.afterShift, beforeShift: d.beforeShift });
    }));
    return out;
  }

  /** Minutes a day needs: 0 on a weekly off or holiday, half with half-day leave, else the shift's full day. */
  async needOn(employeeId: string, date: Date, full: number) {
    const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, include: { shift: true } });
    if ((e?.shift?.weeklyOffDays ?? [0]).includes(date.getUTCDay()) || (await this.prisma.holiday.findUnique({ where: { date } }))) return 0;
    return Math.round(full * (1 - leavePart(await this.partLeave(employeeId, date))));
  }

  /**
   * When the server starts: finished days without their needed hours get them (with today's shift, as they were shown
   * until now). Days worked on a weekly off or holiday are counted again, because nothing was missing on them.
   */
  async snapshotDays() {
    const rows = await this.prisma.attendanceRecord.findMany({ where: { checkIn: { not: null }, checkOut: { not: null }, needMinutes: null }, include: { employee: { include: { shift: true, office: true } } } });
    for (const r of rows) {
      const { rules } = await loadRules(this.prisma, r.employeeId), needMinutes = await this.needOn(r.employeeId, r.date, rules.minWorkMinutes);
      const at = workDay(r.checkIn!, r.employee.office?.timezone || 'Asia/Kolkata', r.employee.shift).minutes, { start } = workingSpan(shiftTimes(r.employee.shift), r);
      await this.prisma.attendanceRecord.update({ where: { id: r.id }, data: { needMinutes, arrivalLateMin: needMinutes && at > start + (r.employee.shift?.graceMinutes ?? 10) ? at - start : 0 } });
      if (needMinutes === 0) await this.recompute(r.id);
    }
    return rows.length;
  }

  /** Live numbers for an open (or closed) day: worked, break used / allowed, extra break, exits with times. */
  async dayNumbers(rec: { id: string; employeeId: string; date: Date; checkIn: Date | null; checkOut: Date | null; lateMinutes?: number; needMinutes?: number | null; events?: { type: string; at: Date; source: string | null; method: string | null }[] }, now = new Date()) {
    const manual = await this.prisma.attendanceAdjustment.findMany({ where: { recordId: rec.id }, select: { fromAt: true, toAt: true } });
    if (!rec.checkIn && !manual.length) return null;
    const { rules } = await loadRules(this.prisma, rec.employeeId);
    const [need, events, visits] = await Promise.all([
      rec.needMinutes ?? this.needOn(rec.employeeId, rec.date, rules.minWorkMinutes),
      rec.events ? Promise.resolve(rec.events) : this.prisma.attendanceEvent.findMany({ where: { recordId: rec.id }, select: { type: true, at: true, source: true, method: true } }),
      this.prisma.clientVisit.findMany({ where: { employeeId: rec.employeeId, date: rec.date, status: 'APPROVED' } }),
    ]);
    const d = computeDay(events, rec.checkIn, rec.checkIn ? rec.checkOut || now : null, visits, { ...forDay(rules, { needMinutes: need }), coverLate: rules.lateCoverEvening }, manual, now);
    const e = await this.employee(rec.employeeId), end = zonedTime(rec.date.toISOString().slice(0, 10), shiftTimes(e.shift).end, e.office?.timezone || 'Asia/Kolkata');
    const afterShift = afterShiftOf({ ...rec, workMinutes: d.workMinutes, needMinutes: need }, events, visits, manual, rules, end, now);
    const beforeShift = Math.min(d.workMinutes - afterShift, beforeShiftOf({ ...rec, workMinutes: d.workMinutes, needMinutes: need }, events, visits, manual, rules, zonedTime(rec.date.toISOString().slice(0, 10), shiftTimes(e.shift).start, e.office?.timezone || 'Asia/Kolkata'), now));
    return { ...d, afterShift, beforeShift, inShift: d.workMinutes - afterShift - beforeShift };
  }

  /**
   * Recomputes a day's totals and status: events, approved visits, admin-marked worked time and the admin's status
   * (statusOverride wins). An open day (checked in, not out) keeps its live status unless an admin set one.
   */
  async recompute(recordId: string) {
    const r = await this.prisma.attendanceRecord.findUniqueOrThrow({ where: { id: recordId }, include: { events: { orderBy: { at: 'asc' } } } });
    const d = await this.dayNumbers(r);
    const data: any = await this.partLeave(r.employeeId, r.date);
    if (d) Object.assign(data, { workMinutes: d.workMinutes, breakMinutes: d.breakMinutes, visitMinutes: d.visitMinutes, extraMinutes: d.extraMinutes, overtimeMin: d.overtimeMin, extraBreakMinutes: d.extraBreakMinutes, exitCount: d.exitCount, exitMinutes: d.exitMinutes, shortHours: d.shortHours });
    const open = !!r.checkIn && !r.checkOut;
    if (d && !open) data.needMinutes = d.targetMinutes; // kept with the day: a later shift change does not alter it
    if (d?.targetMinutes === 0) { data.lateMinutes = 0; data.arrivalLateMin = 0; }
    if (r.statusOverride) data.status = r.statusOverride;
    else if (d && !open) {
      // Setting "late can be covered" (on by default): came late but stayed on until a full day was worked = Present, not Late.
      let late = r.lateMinutes > 0 && d.targetMinutes > 0;
      if (late && !d.halfDay) {
        const { rules } = await loadRules(this.prisma, r.employeeId);
        if (rules.lateCoverEvening && d.workMinutes >= d.targetMinutes) late = false;
      }
      const missing = await this.missingTime(r, d.workMinutes);
      if (missing != null) { data.lateMinutes = missing; late = missing > 0; }
      data.status = d.halfDay ? 'HALF_DAY' : late ? 'LATE' : 'PRESENT';
    }
    // Came to work on a full leave day: Present (or half day), and that much of the leave is given back.
    if (d && !open && r.checkIn && d.targetMinutes > 0 && (await this.fullLeave(r.employeeId, r.date))) {
      const { rules } = await loadRules(this.prisma, r.employeeId), w = d.workMinutes, full = rules.minWorkMinutes, grace = (await this.employee(r.employeeId)).shift?.graceMinutes ?? 10;
      const whole = w >= full - grace, half = w >= rules.halfDayMinutes;
      Object.assign(data, { leaveUsed: whole ? 0 : half ? 0.5 : 1, needMinutes: Math.min(w, full), lateMinutes: 0, arrivalLateMin: 0, shortHours: false }); // nothing was required, so nothing is missing
      if (!r.statusOverride) data.status = whole ? 'PRESENT' : half ? 'HALF_DAY' : 'LEAVE';
    } else if (d && !open) data.leaveUsed = null;
    if (d && !open && !r.checkIn && !r.statusOverride && d.workMinutes === 0) delete data.status;
    if (data.status && data.status !== 'ABSENT' && r.leaveDeduct && r.status === 'ABSENT') data.leaveDeduct = null; // not absent any more: leave / LOP given back
    return this.prisma.attendanceRecord.update({ where: { id: recordId }, data });
  }

  /**
   * After midnight a day is final: hours below the full day make it late by the missing time, also for someone who
   * arrived on time. A few minutes within the shift's late allowance do not count for someone who arrived on time.
   * Null = the rule does not apply: day not over or before it started (setting shortDayLateFrom), no check-in, making up
   * late time switched off, or the day was a weekly off, holiday or approved leave.
   */
  private async missingTime(r: { id: string; employeeId: string; date: Date; checkIn: Date | null; lateMinutes: number; needMinutes?: number | null; events: { type: string }[] }, workMinutes: number, now = new Date()): Promise<number | null> {
    const day = r.date.toISOString().slice(0, 10);
    if (!r.checkIn || day < String(await this.leave.setting<any>('shortDayLateFrom', '2026-12-18'))) return null;
    if (r.events.filter(x => x.type.startsWith('EXTRA')).pop()?.type === 'EXTRA_IN') return null; // additional hours not closed yet
    const e = await this.prisma.employee.findUnique({ where: { id: r.employeeId }, include: { shift: true, office: true } });
    if (localParts(now, e?.office?.timezone || 'Asia/Kolkata').date <= day) return null;
    const { rules } = await loadRules(this.prisma, r.employeeId);
    if (!rules.lateCoverEvening || (e?.shift?.weeklyOffDays ?? [0]).includes(r.date.getUTCDay())) return null;
    if (await this.prisma.holiday.findUnique({ where: { date: r.date } })) return null;
    if (await this.prisma.leaveRequest.findFirst({ where: { employeeId: r.employeeId, status: 'APPROVED', kind: { not: 'WFH' }, half: null, OR: [{ dates: { has: r.date } }, { dates: { isEmpty: true }, fromDate: { lte: r.date }, toDate: { gte: r.date } }] } })) return null;
    const missing = Math.max(0, (r.needMinutes ?? (await this.needOn(r.employeeId, r.date, rules.minWorkMinutes))) - workMinutes);
    return r.lateMinutes > 0 || missing > (e?.shift?.graceMinutes ?? 10) ? missing : 0;
  }

  /** Every 15 min: closed days of the last 3 days that are below the full hours get their late time once the day is over. */
  @Cron('*/15 * * * *')
  async settleShortDays(now = new Date()) {
    const rows = await this.prisma.attendanceRecord.findMany({
      where: { date: { gte: new Date(+now - 4 * 864e5) }, statusOverride: null, checkIn: { not: null }, checkOut: { not: null }, OR: [{ shortHours: true }, { status: 'HALF_DAY' }] },
      include: { events: { orderBy: { at: 'asc' }, select: { type: true } } },
    });
    let n = 0;
    for (const r of rows) {
      const missing = await this.missingTime(r, r.workMinutes, now);
      if (missing == null || missing === r.lateMinutes) continue;
      await this.recompute(r.id); n++;
    }
    return n;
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
    // Checked out before the shift ended and back: this is a check-in again, not additional hours (those start after the shift).
    const today = workDay(punchAt, tz, shift), cur = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date: dateOnly(today.date) } }, include: { events: { orderBy: { at: 'asc' } } } });
    const again = !!cur?.checkIn && !!cur.checkOut && +punchAt > +cur.checkOut && today.minutes < shiftTimes(shift).end;
    if (again && inp.type === 'EXTRA_IN') inp.type = 'CHECK_IN';
    if (again && inp.type === 'CHECK_IN' && inp.source !== 'manual') await this.checkLimit(cur!.events, shift);
    const punchDate = dateOnly(workDay(punchAt, tz, shift).date);
    // Auto arrival time: use the moment the phone entered the office as the check-in time.
    // Prefer the arrival the server recorded (reported when it happened); old app versions send it with the punch.
    let presence = inp.type === 'CHECK_IN' ? await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId, date: punchDate } } }) : null;
    if (inp.type === 'CHECK_IN' && !again && inp.source !== 'manual' && (shift?.autoArrivalTime ?? true)) {
      const recorded = presence && presence.stage !== 'LEFT' && this.arrivalAtOffice(presence.distanceM, e.office.geofence.radiusM);
      const arrival = recorded ? presence!.arrivedAt : inp.arrivedAt;
      const maxAge = recorded ? ARRIVAL_MAX_MS : LEGACY_ARRIVAL_MAX_MS;
      const age = arrival ? +punchAt - +arrival : -1;
      if (arrival && age > 0 && age < maxAge) now = arrival;
    }
    let local = workDay(now, tz, shift);
    let date = dateOnly(local.date);
    // Approved work from home today (and the company asks WFH days to check in): check in / out from anywhere.
    const wfh = inp.source !== 'manual' && inp.source !== 'geofence' && !!(await this.wfhOn(employeeId, punchDate)) && (await loadRules(this.prisma, employeeId)).rules.wfhRequiresCheckIn;
    if (wfh && now !== punchAt) { now = punchAt; local = workDay(now, tz, shift); date = dateOnly(local.date); } // no office arrival time at home

    // Automatic check-out: the phone left the office area after the shift ended. No fingerprint/selfie,
    // and the phone is just outside the area by definition.
    const auto = inp.type === 'CHECK_OUT' && inp.source === 'geofence';
    if (auto) {
      if (local.minutes < shiftTimes(shift).end) throw new BadRequestException('Automatic check-out is only allowed after the shift ends');
    }

    // Location verification
    let verify: VerifyStatus = VerifyStatus.MANUAL;
    let distanceM: number | null = null;
    let wifi: 'bssid' | 'ip' | null = null;
    // Special access (set by the admin on the employee): check in / out from anywhere, still with fingerprint / face / selfie.
    const anywhere = e.anywhereAccess && inp.source !== 'manual';
    if (inp.source !== 'manual') {
      // Office WiFi counts as being at the office, so GPS is not needed then (either one is enough).
      const wifis = await this.prisma.officeWifi.findMany({ where: { officeId: e.office.id }, select: { bssid: true, publicIp: true } });
      wifi = wifiMatch(wifis, inp);
      if (inp.latitude == null || inp.longitude == null) { if (!wfh && !wifi && !anywhere) throw new BadRequestException('Location is required. Turn on location or connect to the office WiFi.'); }
      else distanceM = haversineM(inp.latitude, inp.longitude, e.office.geofence.latitude, e.office.geofence.longitude);
      const out = inp.latitude == null || inp.longitude == null ? 0 : outsideBy(e.office.geofence, inp.latitude, inp.longitude);
      verify = out <= 0 || wfh || wifi || anywhere ? VerifyStatus.VERIFIED : VerifyStatus.OUTSIDE_RADIUS;
      if (auto) verify = out <= 1000 ? VerifyStatus.VERIFIED : VerifyStatus.OUTSIDE_RADIUS;
      // Verification: selfie, phone fingerprint/face, or either (per shift)
      const vm = shift?.verifyMethod || 'EITHER';
      const needsVerify = !auto && (inp.type === 'CHECK_IN' || inp.type === 'EXTRA_IN' || (inp.type === 'CHECK_OUT' && shift?.checkoutSelfie));
      if (needsVerify) {
        const method = inp.photo ? 'selfie' : inp.method;
        if (vm === 'SELFIE' && method !== 'selfie') throw new BadRequestException('A selfie is required');
        if (vm === 'BIOMETRIC' && method !== 'biometric') throw new BadRequestException('Fingerprint or face confirmation is required');
        if (vm === 'EITHER' && !method) throw new BadRequestException('Confirm with fingerprint, face or a selfie');
        inp.method = method as any;
      }
      if (verify === VerifyStatus.OUTSIDE_RADIUS && !auto && inp.type !== 'EXTRA_OUT' && inp.latitude != null && inp.longitude != null) {
        await this.notify.toAdmins('verification_failed', 'Attendance verification failed', `${e.name} (${e.employeeCode}) tried to ${inp.type === 'CHECK_IN' ? 'check in' : 'check out'} ${Math.round(outsideBy(e.office.geofence, inp.latitude, inp.longitude))} m outside ${e.office.name}.`);
        throw new BadRequestException(`You are ${Math.round(outsideBy(e.office.geofence, inp.latitude, inp.longitude))} m outside the office area. Move inside ${e.office.name} or connect to the office WiFi to continue.`);
      }
    }

    let record = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (inp.type === 'CHECK_IN') {
      if (record?.checkIn && record.verifyStatus === VerifyStatus.UNVERIFIED) {
        // Checked in automatically on arrival, confirmed now: the check-in time stays the arrival time.
        if (verify !== VerifyStatus.VERIFIED) throw new BadRequestException('Confirm with fingerprint, face or selfie to verify your check-in');
        const ev = await this.prisma.attendanceEvent.findFirst({ where: { recordId: record.id, type: 'CHECK_IN' }, orderBy: { at: 'asc' } });
        if (ev) {
          await this.prisma.attendanceEvent.update({ where: { id: ev.id }, data: { verify, method: inp.method, receivedAt: new Date() } });
          if (inp.photo) await this.savePhoto(ev.id, inp.photo);
        }
        record = await this.prisma.attendanceRecord.update({ where: { id: record.id }, data: { verifyStatus: verify } });
        this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type: 'CHECK_IN', at: record.checkIn, record });
        await this.notify.toAdmins('checkin_verified', `${e.name} verified their check-in`, `${e.employeeCode} confirmed the automatic check-in${inp.photo ? ' with a selfie' : ''}.`);
        return { record, event: ev };
      }
      if (record && again) return this.checkInAgain(record, cur!.events, inp, now, verify, { distanceM, wifi, e, tz });
      const run = record && !record.checkOut ? cur?.events.filter(x => x.type === 'BREAK_START' || x.type === 'BREAK_END').at(-1) : null;
      if (record && run?.type === 'BREAK_START' && run.source === 'geofence' && inp.source !== 'manual') return this.checkInAgain(record, cur!.events, inp, now, verify, { distanceM, wifi, e, tz }); // out (at the client), and checks in at the office
      if (record?.checkIn) throw new ConflictException('Already checked in today');
      const part = await this.partLeave(employeeId, date), onLeave = await this.fullLeave(employeeId, date);
      const { start } = workingSpan(shiftTimes(shift), part);
      const lateMinutes = !onLeave && (await this.needOn(employeeId, date, 2)) > 0 ? await this.lateBy(e, date, start, local.minutes) : 0; // not on a weekly off, holiday or leave day
      record = await this.prisma.attendanceRecord.upsert({
        where: { employeeId_date: { employeeId, date } },
        create: { employeeId, officeId: e.officeId, date, checkIn: now, status: AttendanceStatus.WORKING, lateMinutes, arrivalLateMin: lateMinutes, ...part, verifyStatus: verify, wfh },
        update: { checkIn: now, status: AttendanceStatus.WORKING, lateMinutes, arrivalLateMin: lateMinutes, ...part, verifyStatus: verify, officeId: e.officeId, wfh },
      });
    } else {
      if (!record?.checkIn) throw new ConflictException('You have not checked in today');
      if (inp.type === 'CHECK_OUT' && +now <= +record.checkIn) throw new BadRequestException('The check-out must be after the check-in');
      if (inp.type === 'CHECK_OUT' && record.checkOut) throw new ConflictException('Already checked out today');
      if (inp.type === 'EXTRA_IN' || inp.type === 'EXTRA_OUT') {
        const lastX = await this.prisma.attendanceEvent.findFirst({ where: { recordId: record.id, type: { in: ['EXTRA_IN', 'EXTRA_OUT'] } }, orderBy: { at: 'desc' } });
        const inExtra = lastX?.type === 'EXTRA_IN';
        if (inp.type === 'EXTRA_IN') {
          if (!record.checkOut) throw new ConflictException('Check out first, then start additional hours');
          if (inExtra) throw new ConflictException('Additional hours already started');
          if (!(await this.leave.setting('extraHoursEnabled', true))) throw new BadRequestException('Additional hours are turned off by your admin');
        } else if (!inExtra) throw new ConflictException('Additional hours have not started');
      }
    }

    // Stopping additional hours outside the office: only the time up to the last moment seen in the office counts.
    let stopNote: string | undefined;
    if (inp.type === 'EXTRA_OUT' && verify === VerifyStatus.OUTSIDE_RADIUS) {
      const start = await this.prisma.attendanceEvent.findFirst({ where: { recordId: record.id, type: 'EXTRA_IN' }, orderBy: { at: 'desc' } });
      const p = await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId, date: record.date } } });
      const lastIn = p?.zoneInside === false && p.zoneAt ? p.zoneAt : null;
      now = new Date(Math.max(+(start?.at || now), Math.min(+now, +(lastIn || start?.at || now))));
      stopNote = 'outside';
    }
    const event = await this.prisma.attendanceEvent.create({
      data: { recordId: record.id, employeeId, type: inp.type, at: now, method: stopNote || (inp.source === 'manual' ? 'manual' : auto ? 'auto' : inp.method), arrivedAt: now !== punchAt && !stopNote ? now : inp.arrivedAt, latitude: inp.latitude, longitude: inp.longitude, distanceM, accuracyM: inp.accuracyM, confidence: inp.source === 'manual' ? null : confidenceOf({ inside: !auto, outM: inp.latitude == null || inp.longitude == null ? null : outsideBy(e.office.geofence, inp.latitude, inp.longitude), accuracyM: inp.accuracyM, onWifi: !!wifi }), verify, source: wfh ? 'wfh' : anywhere ? 'anywhere' : inp.source || 'app', clientId: inp.clientId, offline: !!inp.offline, wifi },
    });
    if (inp.photo) await this.savePhoto(event.id, inp.photo);
    if (inp.mocked) await this.flag(employeeId, record.date, 'MOCK_LOCATION', `${inp.type.replace('_', ' ').toLowerCase()} at ${new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(now)} with a fake-location app on.`);
    if (inp.type === 'CHECK_IN') await this.clearFlag(employeeId, date, 'ARRIVED_NOT_CONFIRMED');

    if (inp.type === 'CHECK_IN') {
      presence = await this.prisma.presence.upsert({
        where: { employeeId_date: { employeeId, date } },
        create: { employeeId, date, stage: 'CHECKED_IN', arrivedAt: now, stageAt: punchAt, latitude: inp.latitude, longitude: inp.longitude, distanceM, offline: !!inp.offline },
        update: { stage: 'CHECKED_IN', method: null, stageAt: punchAt },
      });
    }
    if (inp.type === 'CHECK_OUT') record = await this.finalize(record.id, punchAt);
    if (inp.type === 'EXTRA_OUT' || inp.type === 'EXTRA_IN') record = await this.finalize(record.id, record.checkOut!);

    const label = { CHECK_IN: 'checked in', CHECK_OUT: auto ? 'was checked out automatically (left the office)' : 'checked out', BREAK_START: 'started a break', BREAK_END: 'ended a break', EXTRA_IN: 'started extra hours', EXTRA_OUT: 'ended extra hours' }[inp.type];
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(now);
    this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type: inp.type, at: now, record });
    if (inp.type === 'CHECK_IN' || inp.type === 'CHECK_OUT') {
      await this.notify.toAdmins(inp.type === 'CHECK_IN' ? 'checked_in' : 'checked_out', `${e.name} ${label}`, `${e.employeeCode} ${label} at ${time}${inp.photo ? ' with a selfie' : ''}${inp.offline ? ' (no internet then, synced now)' : ''}.`);
      await this.notify.toEmployee(employeeId, inp.type === 'CHECK_IN' ? 'checkin_success' : 'checkout_success', inp.type === 'CHECK_IN' ? 'Check-in successful' : auto ? 'Checked out automatically' : 'Check-out successful', auto ? `You left the office after your shift. Check-out recorded at ${time}.` : `Recorded at ${time}.`);
    }
    if (inp.type === 'CHECK_IN' && record.lateMinutes > 0) await this.notify.toEmployee(employeeId, 'late_cover', `You are ${hmText(record.lateMinutes)} late`, `Stay ${hmText(record.lateMinutes)} longer after your shift (until 12 am) and today counts as a full day.`);
    if (inp.type === 'CHECK_IN' && record.lateMinutes > 0) await this.notify.toAdmins('late', `${e.name} arrived late`, `${record.lateMinutes} min late.`);
    return { record, event };
  }

  /** Check-ins of a day: the first one and every return after being out longer than the shift ignores. */
  checkIns(events: { type: string; at: Date; source?: string | null }[], shift: { exitDelayMinutes: number } | null | undefined) {
    let n = 0, left: Date | null = null;
    for (const x of [...events].sort((a, b) => +a.at - +b.at)) {
      if (x.type === 'CHECK_IN') n++;
      else if (x.type === 'BREAK_START' && x.source === 'geofence') left ??= x.at;
      else if (x.type === 'BREAK_END' && left) { if (+x.at - +left >= (shift?.exitDelayMinutes ?? 15) * 60e3) n++; left = null; }
    }
    return Math.max(1, n);
  }

  /** Most check-ins a day (setting maxCheckInsPerDay); null = no limit. */
  async maxCheckIns() {
    const n = Number(await this.leave.setting<any>('maxCheckInsPerDay', 0));
    return n > 0 ? Math.round(n) : null;
  }
  private async checkLimit(events: { type: string; at: Date; source?: string | null }[], shift: any) {
    const max = await this.maxCheckIns();
    if (max != null && this.checkIns(events, shift) >= max) throw new BadRequestException(`You can check in ${max} time${max === 1 ? '' : 's'} a day, and you have used ${max === 1 ? 'it' : 'all of them'}. Ask your admin.`);
  }

  /** Checked out during the shift and back: the day goes on, the time in between is not work. */
  private async checkInAgain(record: any, events: any[], inp: PunchInput, now: Date, verify: VerifyStatus, x: { distanceM: number | null; wifi: string | null; e: any; tz: string }) {
    const lastBreak = events.filter(v => v.type === 'BREAK_START' || v.type === 'BREAK_END').pop(), base = { recordId: record.id, employeeId: record.employeeId };
    if (lastBreak?.type !== 'BREAK_START') await this.prisma.attendanceEvent.create({ data: { ...base, type: 'BREAK_START', at: record.checkOut, verify: VerifyStatus.VERIFIED, source: 'geofence', method: 'auto' } });
    const event = await this.prisma.attendanceEvent.create({ data: { ...base, type: 'BREAK_END', at: now, latitude: inp.latitude, longitude: inp.longitude, distanceM: x.distanceM, accuracyM: inp.accuracyM, wifi: x.wifi, verify, source: inp.source === 'manual' ? 'manual' : 'app', method: inp.source === 'manual' ? 'manual' : inp.method, clientId: inp.clientId, offline: !!inp.offline } });
    if (inp.photo) await this.savePhoto(event.id, inp.photo);
    if (inp.mocked) await this.flag(record.employeeId, record.date, 'MOCK_LOCATION', 'Checked in again with a fake-location app on.');
    const upd = await this.prisma.attendanceRecord.update({ where: { id: record.id }, data: { checkOut: null, longExitAlertAt: null, ...(record.statusOverride ? {} : { status: AttendanceStatus.WORKING }) } });
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: x.tz, hour: '2-digit', minute: '2-digit' }).format(now);
    this.notify.emitAdmins('attendance', { employeeId: record.employeeId, employeeCode: x.e.employeeCode, name: x.e.name, type: 'CHECK_IN', at: now, record: upd });
    await this.notify.toAdmins('checked_in', `${x.e.name} checked in again`, `${x.e.employeeCode} checked in again at ${time}.`);
    await this.notify.toEmployee(record.employeeId, 'checkin_success', 'Checked in again', `Recorded at ${time}.`);
    return { record: upd, event, again: true };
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
    const date = dateOnly(workDay(inp.at, e.office.timezone, e.shift).date);
    const geo = e.office.geofence;
    const distanceM = geo && inp.latitude != null && inp.longitude != null ? haversineM(inp.latitude, inp.longitude, geo.latitude, geo.longitude) : null;
    const where = { employeeId_date: { employeeId, date } };
    const cur = await this.prisma.presence.findUnique({ where });
    if (cur?.stage === 'CHECKED_IN') return { presence: cur, changed: false };
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (rec?.checkIn) {
      // The phone did not know yet that they were checked in at the client: reaching the office ends the trip.
      if (inp.stage === 'ARRIVED' && !rec.checkOut && inp.latitude != null) {
        const run = await this.prisma.attendanceEvent.findFirst({ where: { recordId: rec.id, type: { in: ['BREAK_START', 'BREAK_END'] } }, orderBy: { at: 'desc' } });
        if (run?.type === 'BREAK_START' && run.method === 'visit') await this.zone(employeeId, { at: inp.at, latitude: inp.latitude, longitude: inp.longitude, offline: inp.offline });
      }
      return { presence: cur, changed: false };
    }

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

  /**
   * Recompute working/break minutes and final status from the day's events (see computeDay in rules.ts).
   * Breaks within the allowance are paid when the rules say so; extra break is cut from worked time. Approved client
   * visit time is work. Exits shorter than the grace are ignored. Time back after check-out is extra hours.
   */
  async finalize(recordId: string, checkOut: Date) {
    await this.prisma.attendanceRecord.update({ where: { id: recordId }, data: { checkOut } });
    return this.recompute(recordId);
  }

  /**
   * Closed days still marked Late (or half day) although the worked hours, with the time stayed on, reached the full
   * day. Older days did not have their extra hours in the worked hours: those are counted again from their events.
   * Days with a status set by an admin are left alone. `where` limits the employees.
   */
  async lateCovered(where: any) {
    const rows = await this.prisma.attendanceRecord.findMany({
      where: { status: { in: ['LATE', 'HALF_DAY'] }, statusOverride: null, lateMinutes: { gt: 0 }, checkIn: { not: null }, checkOut: { not: null }, employee: where },
      include: { events: { where: { type: { in: ['EXTRA_IN', 'EXTRA_OUT'] } }, orderBy: { at: 'desc' }, take: 1 }, employee: { select: { name: true, employeeCode: true } } }, orderBy: [{ date: 'desc' }],
    });
    const rules = new Map<string, Rules>();
    const out: { id: string; date: Date; name: string; employeeCode: string; checkIn: Date | null; checkOut: Date | null; lateMinutes: number; extraMinutes: number; workMinutes: number; overtimeMin: number; recount: boolean }[] = [];
    for (const r of rows) {
      if (r.events[0]?.type === 'EXTRA_IN') continue; // additional hours still running
      if (!rules.has(r.employeeId)) rules.set(r.employeeId, (await loadRules(this.prisma, r.employeeId)).rules);
      const ru = rules.get(r.employeeId)!;
      if (!ru.lateCoverEvening) continue;
      const base = { id: r.id, date: r.date, name: r.employee.name, employeeCode: r.employee.employeeCode, checkIn: r.checkIn, checkOut: r.checkOut, lateMinutes: r.lateMinutes };
      if (r.workMinutes < forDay(ru, r).minWorkMinutes) {
        const d = r.events.length ? await this.dayNumbers({ id: r.id, employeeId: r.employeeId, date: r.date, checkIn: r.checkIn, checkOut: r.checkOut, lateMinutes: r.lateMinutes }) : null;
        if (d?.lateCovered) out.push({ ...base, extraMinutes: d.extraMinutes, workMinutes: d.workMinutes, overtimeMin: d.overtimeMin, recount: true });
        continue;
      }
      out.push({ ...base, extraMinutes: r.extraMinutes, workMinutes: r.workMinutes, overtimeMin: overFullDay(r.workMinutes, forDay(ru, r)), recount: false });
    }
    return out;
  }

  /** When the server starts and every night: late days with a full day worked become Present, old ones too. */
  async onApplicationBootstrap() { await this.snapshotDays().catch(err => console.error('snapshotDays failed', err)); await this.settleLateDays().catch(err => console.error('settleLateDays failed', err)); }

  @Cron('30 3 * * *')
  async settleLateDays() {
    const days = await this.applyLateCovered({});
    if (days.length) await audit(this.prisma, null, 'attendance.late_covered', undefined, { days: days.map(d => ({ id: d.id, date: d.date, employeeCode: d.employeeCode })) });
    return days.length;
  }

  /** Marks days from lateCovered() Present (all, or the chosen ones). Check-in and check-out times are not changed. */
  async applyLateCovered(where: any, ids?: string[]) {
    const days = (await this.lateCovered(where)).filter(d => !ids || ids.includes(d.id));
    for (const d of days.filter(x => x.recount)) await this.recompute(d.id);
    await this.prisma.$transaction(days.filter(x => !x.recount).map(d => this.prisma.attendanceRecord.update({ where: { id: d.id }, data: { status: 'PRESENT', overtimeMin: d.overtimeMin } })));
    return days;
  }

  // ---- Admin changes to a day (attendance calendar)

  /** The record of a day for an admin change, created if missing (remembers how it was, for undo). */
  private async recordForAdjust(employeeId: string, date: string) {
    const e = await this.employee(employeeId);
    const tz = e.office?.timezone || 'Asia/Kolkata';
    if (date > localParts(new Date(), tz).date) throw new BadRequestException('Future days can not be changed');
    const d = dateOnly(date);
    const cur = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date: d } } });
    if (cur) {
      if (cur.origStatus == null && !cur.adminCreated) return this.prisma.attendanceRecord.update({ where: { id: cur.id }, data: { origStatus: cur.status, origLeaveDeduct: cur.leaveDeduct } });
      return cur;
    }
    return this.prisma.attendanceRecord.create({ data: { employeeId, officeId: e.officeId, date: d, status: 'ABSENT', adminCreated: true } });
  }

  /**
   * Sets the status of one or more days. PRESENT with fullDay also marks the shift hours as worked.
   * ABSENT uses a leave when the month has one (or loss of pay), like an automatic absence.
   */
  async adjustDays(adminId: string, employeeId: string, dates: string[], status: AttendanceStatus, opts: { fullDay?: boolean; note?: string } = {}) {
    const e = await this.employee(employeeId);
    const tz = e.office?.timezone || 'Asia/Kolkata', sh = e.shift;
    const out = [];
    for (const date of [...new Set(dates)].sort()) {
      const rec = await this.recordForAdjust(employeeId, date);
      const data: any = { statusOverride: status, adjustNote: opts.note || null };
      if (status === 'ABSENT') data.leaveDeduct = await this.leave.absenceDeduct(employeeId, dateOnly(date));
      else if (rec.status === 'ABSENT' || rec.leaveDeduct) data.leaveDeduct = status === 'LEAVE' ? rec.leaveDeduct : null;
      if (status === 'WFH') data.wfh = true;
      await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data });
      if (opts.fullDay && (status === 'PRESENT' || status === 'WFH')) {
        const start = sh ? hm(sh.startTime) : 9 * 60 + 30; let end = sh ? hm(sh.endTime) : 18 * 60 + 30; if (end <= start) end += 1440;
        await this.prisma.attendanceAdjustment.create({ data: { recordId: rec.id, employeeId, fromAt: zonedTime(date, start, tz), toAt: zonedTime(date, end, tz), note: opts.note || 'Full day', byAdminId: adminId } });
      }
      out.push(await this.recompute(rec.id));
    }
    const label = ({ PRESENT: 'present', HALF_DAY: 'half day', ABSENT: 'absent', WFH: 'work from home', LEAVE: 'on leave' } as any)[status] || status.toLowerCase();
    await this.notify.toEmployee(employeeId, 'attendance_adjusted', 'Attendance updated by your admin', `${dates.length === 1 ? dates[0] : `${dates.length} days (${dates.sort()[0]} to ${dates.sort().at(-1)})`} marked ${label}${opts.fullDay ? ' (full day)' : ''}.${opts.note ? ` Note: ${opts.note}` : ''}`);
    return out;
  }

  /** Marks time ranges of a day (office-local "HH:mm") as worked. */
  async addWorkedTime(adminId: string, employeeId: string, date: string, ranges: { from: string; to: string }[], note?: string) {
    const e = await this.employee(employeeId);
    const tz = e.office?.timezone || 'Asia/Kolkata';
    const ok = (t: string) => /^\d{2}:\d{2}$/.test(t);
    const list = ranges.filter(r => ok(r.from) && ok(r.to)).map(r => ({ a: hm(r.from), b: r.to === '00:00' ? 1440 : hm(r.to) })).filter(r => r.b > r.a);
    if (!list.length) throw new BadRequestException('Choose the hours to mark as worked');
    const rec = await this.recordForAdjust(employeeId, date);
    for (const r of list) await this.prisma.attendanceAdjustment.create({ data: { recordId: rec.id, employeeId, fromAt: zonedTime(date, r.a, tz), toAt: zonedTime(date, r.b, tz), note: note || null, byAdminId: adminId } });
    if (rec.checkIn) await this.applyLeave(employeeId, dateOnly(date)); // less late, when the morning is covered
    const upd = await this.recompute(rec.id);
    const mins = list.reduce((t, r) => t + r.b - r.a, 0);
    await this.notify.toEmployee(employeeId, 'attendance_adjusted', 'Attendance updated by your admin', `${Math.floor(mins / 60)}h ${mins % 60}m on ${date} marked as worked (${list.map(r => `${String(Math.floor(r.a / 60)).padStart(2, '0')}:${String(r.a % 60).padStart(2, '0')}-${String(Math.floor(r.b / 60) % 24).padStart(2, '0')}:${String(r.b % 60).padStart(2, '0')}`).join(', ')}).${note ? ` Note: ${note}` : ''}`);
    return upd;
  }

  /** Removes one marked-as-worked range. */
  async removeWorkedTime(id: string) {
    const a = await this.prisma.attendanceAdjustment.findUnique({ where: { id } });
    if (!a) throw new NotFoundException();
    await this.prisma.attendanceAdjustment.delete({ where: { id } });
    const day = await this.prisma.attendanceRecord.findUnique({ where: { id: a.recordId }, select: { date: true, checkIn: true } });
    if (day?.checkIn) await this.applyLeave(a.employeeId, day.date);
    return this.recompute(a.recordId);
  }

  /** Undoes every admin change to a day: back to how it was (a record made by an admin is deleted). */
  async resetDay(employeeId: string, date: string) {
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date: dateOnly(date) } } });
    if (!rec) return { ok: true };
    await this.prisma.attendanceAdjustment.deleteMany({ where: { recordId: rec.id } });
    if (rec.adminCreated && !rec.checkIn) { await this.prisma.attendanceRecord.delete({ where: { id: rec.id } }); return { ok: true, deleted: true }; }
    await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data: { statusOverride: null, adjustNote: null, ...(rec.origStatus ? { status: rec.origStatus, leaveDeduct: rec.origLeaveDeduct } : {}), origStatus: null, origLeaveDeduct: null } });
    return rec.checkIn ? this.recompute(rec.id) : this.prisma.attendanceRecord.findUnique({ where: { id: rec.id } });
  }

  /**
   * Counts a decided visit in a finished day. When the day was closed before the approved visit ended (checked out
   * when the approved time was over, or when they left), the day now ends with the visit, but never after the moment
   * they came back for extra hours. An open day needs nothing: its visits are read live.
   */
  async applyVisit(v: { employeeId: string; date: Date; fromAt: Date; toAt: Date; status: string }) {
    const day = () => this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: v.employeeId, date: v.date } }, include: { events: { orderBy: { at: 'asc' } } } });
    let rec = await day();
    if (v.status === 'REJECTED' && rec && (await this.undoVisitCheckIn(rec as any))) rec = await day();
    if (!rec?.checkIn) { await this.visitCheckIn(v.employeeId, v.date); return null; } // no check-in needed for an approved visit
    if (+v.fromAt < +rec.checkIn) await this.applyLeave(v.employeeId, v.date); // went to the client first: less late, or not late
    if (!rec.checkOut) return null;
    let end = rec.checkOut;
    const lastBreak = [...rec.events].reverse().find(x => x.type === 'BREAK_START' || x.type === 'BREAK_END');
    // Closed while still out: the visit may start after they left the office, up to the approved hours.
    const stillOut = lastBreak?.type === 'BREAK_START' && +v.toAt > +lastBreak.at;
    if (v.status === 'APPROVED' && +v.toAt > +end && stillOut) { // checked out otherwise: the visit counts by itself (visitsAfterCheckOut)
      const back = rec.events.find(x => x.type === 'EXTRA_IN' && +x.at >= +rec.checkOut!)?.at;
      end = back && +back < +v.toAt ? back : v.toAt;
    } else if (v.status === 'REJECTED' && lastBreak?.type === 'BREAK_START' && +end > +lastBreak.at && +end <= +v.toAt) {
      // Approval taken back, and the day had ended with this visit: it ends when they left the office, or with another approved visit.
      const others = await this.prisma.clientVisit.findMany({ where: { employeeId: v.employeeId, date: v.date, status: 'APPROVED' } });
      end = new Date(Math.max(+lastBreak.at, ...others.filter(o => +o.toAt > +lastBreak.at && +o.toAt <= +rec.checkOut!).map(o => +o.toAt)));
    }
    return this.finalize(rec.id, end);
  }

  /**
   * Every 5 min: a client visit is over and the employee is not back in the office 15 min later = checked out at the
   * visit's end. Coming back during the shift checks them in again (zone()). A later end they already asked for, or another
   * visit later that day, is waited for.
   */
  @Cron('*/5 * * * *')
  async endVisits(now = new Date()) {
    const open = await this.prisma.attendanceRecord.findMany({
      where: { checkIn: { not: null }, checkOut: null, wfh: false, date: { gte: new Date(+now - 3 * 864e5) } },
      include: { events: { where: { type: { in: ['BREAK_START', 'BREAK_END'] } }, orderBy: { at: 'desc' }, take: 1 }, employee: { include: { office: true } } },
    });
    let closed = 0;
    for (const r of open) {
      const left = r.events[0];
      if (left?.type !== 'BREAK_START' || left.source !== 'geofence') continue;
      const visits = await this.prisma.clientVisit.findMany({ where: { employeeId: r.employeeId, date: r.date, status: { in: ['PENDING', 'APPROVED'] } }, orderBy: { fromAt: 'asc' } });
      let end: Date | null = null, client = '';
      for (const v of visits) {
        const to = v.extraStatus === 'PENDING' && v.extraTo ? v.extraTo : v.toAt;
        if (+to <= +left.at) continue;
        if (!end || +to > +end) { end = to; client = v.client; }
      }
      if (!end || +now < +end + 15 * 60e3) continue;
      await this.prisma.attendanceEvent.create({ data: { recordId: r.id, employeeId: r.employeeId, type: 'CHECK_OUT', at: end, verify: VerifyStatus.MANUAL, source: 'system', method: 'visit_end' } });
      const rec = await this.finalize(r.id, end);
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: r.employee.office?.timezone || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(end);
      await this.notify.toEmployee(r.employeeId, 'visit_end', `Checked out at ${time}`, `Your visit to ${client} ended at ${time} and you are not back in the office. Coming back checks you in again. Still at the client? Open Client visits and add extra time.`);
      await this.notify.toAdmins('visit_end', `${r.employee.name} did not come back after a client visit`, `${r.employee.employeeCode}: the visit to ${client} ended at ${time}. Checked out at ${time}.`);
      this.notify.emitAdmins('attendance', { employeeId: r.employeeId, type: 'CHECK_OUT', at: end, record: rec });
      closed++;
    }
    return closed;
  }

  /** A pending or approved client visit covering this moment. */
  private activeVisit(employeeId: string, at: Date) {
    return this.prisma.clientVisit.findFirst({ where: { employeeId, status: { in: ['PENDING', 'APPROVED'] }, fromAt: { lte: at }, toAt: { gte: at } } });
  }

  /**
   * The phone reports where it is after check-in (on entering/leaving the office area, and every few minutes while
   * the web app is open). The server decides, from the exact office area:
   *  - left during the shift -> automatic break (or client visit time, if a visit covers it)
   *  - back during the shift -> automatic break ends
   *  - left after the shift -> automatic check-out
   *  - checked out during the shift, left and came back before it ends -> checked in again (no new verification)
   *  - back after check-out and after the shift -> extra hours start; leaving again ends them
   * Just outside the area, leaving waits exitConfirmMinutes (office detection settings) and is dropped when the phone is
   * seen inside again; the first moment outside is the time that counts. The same for returning (entryConfirmMinutes).
   * Before check-in it is the same as presence (arrived / left).
   */
  async zone(employeeId: string, inp: ZoneInput) {
    const e = await this.employee(employeeId);
    const geo = e.office?.geofence;
    if (!e.office || !geo) throw new BadRequestException('No office location assigned. Contact your admin.');
    const age = Date.now() - +inp.at;
    if (isNaN(age)) throw new BadRequestException('Invalid time');
    if (age > OFFLINE_MAX_MS) throw new BadRequestException('Too old to sync');
    if (age < -2 * 60e3) throw new BadRequestException('Time is in the future. Check the phone date and time.');
    if (age < 0) inp.at = new Date();
    if (inp.clientId && await this.prisma.attendanceEvent.findUnique({ where: { clientId: inp.clientId } })) return { action: 'duplicate' };
    const tz = e.office.timezone, det = resolveDetection(e.office.detection, e.shift?.detection);
    let local = workDay(inp.at, tz, e.shift);
    const date = dateOnly(local.date);
    // The server checks the area itself. GPS drifts at the edge: inside = within 15 m, left = more than 30 m out.
    const hasLoc = inp.latitude != null && inp.longitude != null;
    const out = hasLoc ? outsideBy(geo, inp.latitude!, inp.longitude!) : null;
    // Office WiFi beats GPS: on it, the phone is inside even if GPS drifts out. Losing WiFi proves nothing (GPS decides).
    const onWifi = !!(await this.officeWifi(e.office.id, { bssid: inp.bssid, ip: inp.ip, offline: inp.offline }));
    const insideNow = onWifi || (out != null ? out <= 15 : inp.inside === true);
    const leaving = !onWifi && (out != null ? out > 30 : inp.inside === false);
    if (e.anywhereAccess) return { action: 'anywhere' }; // special access: the office area does not matter
    const clock = (d: Date) => new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(d);
    // A fake-location app proves nothing about where the phone is: attendance stays as it is and the admin checks.
    if (inp.mocked) { await this.flag(employeeId, date, 'MOCK_LOCATION', `Fake-location app on at ${clock(inp.at)}. Entries and exits are not recorded while it is on.`); return { action: 'mock' }; }
    // Too inexact to prove leaving (indoors, tunnels): change nothing, the next report decides.
    if (leaving && out != null && inp.accuracyM != null && inp.accuracyM > det.maxAccuracyM && out <= inp.accuracyM) return { action: 'uncertain', retryMinutes: det.retryMinutes };
    if (onWifi && out != null && out > 500 && inp.accuracyM != null && inp.accuracyM <= 100) await this.flag(employeeId, date, 'SIGNALS_CONFLICT', `Office WiFi at ${clock(inp.at)} but GPS ${Math.round(out)} m away.`);
    if (!hasLoc && !onWifi && inp.inside === undefined) return { action: 'none' }; // some other WiFi, no GPS: says nothing about where they are
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } }, include: { events: { orderBy: { at: 'asc' } } } });
    if (!rec?.checkIn) {
      if (insideNow || leaving) await this.presence(employeeId, { stage: insideNow ? 'ARRIVED' : 'LEFT', at: inp.at, latitude: inp.latitude ?? (onWifi ? geo.latitude : undefined), longitude: inp.longitude ?? (onWifi ? geo.longitude : undefined), offline: inp.offline }); // on the office WiFi = at the office
      return { action: 'presence' };
    }
    if (rec.wfh) return { action: 'wfh' }; // working from home: the office area does not matter today
    const before = await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId, date } } }); // the report before this one
    if (hasLoc && before?.zoneLat != null && before.zoneAt) {
      const km = haversineM(before.zoneLat, before.zoneLng!, inp.latitude!, inp.longitude!) / 1000, h = (+inp.at - +before.zoneAt) / 3600e3;
      if (km > 5 && h > 0 && km / h > 300) await this.flag(employeeId, date, 'LOCATION_JUMP', `${Math.round(km)} km in ${Math.max(1, Math.round(h * 60))} min at ${clock(inp.at)}.`);
    }
    if (!inp.confirmed) await this.prisma.presence.updateMany({ where: { employeeId, date }, data: { zoneAt: inp.at, unknownAlertAt: null, ...(hasLoc ? { zoneLat: inp.latitude, zoneLng: inp.longitude, zoneAccuracyM: inp.accuracyM ?? null } : {}), ...(insideNow || leaving ? { zoneInside: insideNow } : {}) } });
    const { end } = shiftTimes(e.shift);
    const evs = rec.events;
    const lastBreak = [...evs].reverse().find(x => x.type === 'BREAK_START' || x.type === 'BREAK_END');
    const onBreak = lastBreak?.type === 'BREAK_START';
    const lastExtra = [...evs].reverse().find(x => x.type === 'EXTRA_IN' || x.type === 'EXTRA_OUT');
    const inExtra = lastExtra?.type === 'EXTRA_IN';
    // Confirm before acting. Clearly away (over 150 m), or sent later from the phone's queue, needs no waiting.
    const out_ = !rec.checkOut ? onBreak : !inExtra; // counted as out now
    const change = leaving && !out_ ? 'EXIT' : insideNow && out_ ? 'ENTRY' : null;
    const wait = change === 'EXIT' ? (out != null && out > 150 ? 0 : det.exitConfirmMinutes) : change === 'ENTRY' ? det.entryConfirmMinutes : 0;
    const setPending = (kind: string | null, at: Date | null) => this.prisma.presence.updateMany({ where: { employeeId, date }, data: { pendingKind: kind, pendingAt: at } });
    if (!inp.confirmed && before?.pendingKind && (insideNow || leaving) && before.pendingKind !== change) await setPending(null, null); // turned out not to be one
    if (!inp.confirmed && !inp.offline && change && wait > 0) {
      const first = before?.pendingKind === change ? before.pendingAt : null;
      if (!first || +inp.at - +first < wait * 60e3) {
        if (!first) await setPending(change, inp.at);
        return { action: change === 'EXIT' ? 'confirming_exit' : 'confirming_entry', retryMinutes: det.retryMinutes };
      }
      inp.at = first; // the time that counts is when it was first seen
      local = workDay(inp.at, tz, e.shift);
    }
    if (change && (inp.confirmed || before?.pendingKind === change)) await setPending(null, null);
    const afterEnd = local.minutes >= end;
    const confidence = inp.confirmed === 'unsure' ? 'LOW' : confidenceOf({ inside: insideNow, outM: out, accuracyM: inp.accuracyM, onWifi });
    if (change === 'EXIT' && confidence === 'LOW') await this.flag(employeeId, date, 'UNSURE_EXIT', `Left at ${clock(inp.at)} by one weak location report${out != null ? ` (${Math.round(out)} m outside)` : ''}. Please check.`);
    // The admin's limit of check-ins a day: coming back once more does not check in; the admin sees it.
    if (change === 'ENTRY' && !(rec.checkOut && afterEnd)) {
      const max = await this.maxCheckIns(), out0 = onBreak ? lastBreak!.at : rec.checkOut;
      if (max != null && out0 && +inp.at - +out0 >= (e.shift?.exitDelayMinutes ?? 15) * 60e3 && this.checkIns(evs, e.shift) >= max) {
        await this.flag(employeeId, date, 'CHECKIN_LIMIT', `Came back at ${clock(inp.at)}, but all ${max} check-ins of the day were used. The time since then is not counted.`);
        return { action: 'limit', inside: insideNow };
      }
    }
    if (change === 'EXIT' && !det.autoExit) return { action: 'none', inside: insideNow };
    if (change === 'ENTRY' && (rec.checkOut && afterEnd ? !det.afterShift : !det.autoReturn)) {
      // Automatic return is off for this office: ask them to check in, once for each time they were out.
      if (rec.checkOut && !afterEnd && before?.zoneInside === false && !(await this.prisma.notification.count({ where: { employeeId, type: 'verify_checkin', createdAt: { gte: rec.checkOut } } }))) {
        await this.notify.toEmployee(employeeId, 'verify_checkin', 'Check in: you are back at the office', `You checked out at ${clock(rec.checkOut)}. Check in again to continue your shift.`);
        return { action: 'ask_check_in', inside: insideNow };
      }
      return { action: 'none', inside: insideNow };
    }
    // Coming back asks for fingerprint / face again (app versions that can show it). The time counts either way.
    const outSince = onBreak ? lastBreak!.at : rec.checkOut;
    const askReturn = det.reverifyOnReturn && (inp.accuracyM != null || inp.wifiOnly) && !!outSince && +inp.at - +outSince >= (e.shift?.exitDelayMinutes ?? 15) * 60e3;
    const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(inp.at);
    const loc = { latitude: inp.latitude, longitude: inp.longitude, distanceM: hasLoc ? haversineM(inp.latitude!, inp.longitude!, geo.latitude, geo.longitude) : null };
    const add = (type: EventType, method: string) => this.prisma.attendanceEvent.create({ data: { recordId: rec.id, employeeId, type, at: inp.at, ...loc, accuracyM: inp.accuracyM, confidence, verify: askReturn && (type === 'BREAK_END' || type === 'EXTRA_IN') ? VerifyStatus.UNVERIFIED : VerifyStatus.VERIFIED, source: 'geofence', method, clientId: inp.clientId, offline: !!inp.offline } });
    const emit = (type: string) => this.notify.emitAdmins('attendance', { employeeId, employeeCode: e.employeeCode, name: e.name, type, at: inp.at });
    let action = 'none';

    if (!rec.checkOut) {
      if (leaving && afterEnd) {
        await this.punch(employeeId, { type: 'CHECK_OUT', source: 'geofence', latitude: inp.latitude, longitude: inp.longitude, at: inp.at, offline: inp.offline, clientId: inp.clientId, accuracyM: inp.accuracyM });
        action = 'checked_out';
      } else if (leaving && !onBreak) {
        const visit = await this.activeVisit(employeeId, inp.at);
        await add('BREAK_START', visit ? 'visit' : 'auto');
        action = 'break_start';
        await this.notify.toAdmins('zone_left', visit ? `${e.name} left for a client visit` : `${e.name} left the office during the shift`,
          visit ? `${e.employeeCode} left at ${time} for ${visit.client}${visit.status === 'PENDING' ? ' (visit not approved yet)' : ''}.` : `${e.employeeCode} left the office area at ${time}. Counted as a break until they come back.`);
        const asOut = (await loadRules(this.prisma, employeeId)).rules.exitIsCheckout;
        await this.notify.toEmployee(employeeId, 'auto_break', visit ? 'Client visit started' : asOut ? `Checked out at ${time}` : 'Break started automatically', visit ? `You left the office at ${time} for ${visit.client}.` : asOut ? `You left the office at ${time}. Coming back checks you in again automatically.` : `You left the office at ${time}. This time counts as a break until you are back.`);
        emit('BREAK_START');
        // Too many exits today: tell the admins once, when the limit is first passed.
        const { rules } = await loadRules(this.prisma, employeeId);
        const exits = evs.filter(x => x.type === 'BREAK_START' && x.source === 'geofence').length + 1;
        if (rules.maxExitsPerDay != null && exits === rules.maxExitsPerDay + 1 && (await this.leave.setting('alertManyExits', true)))
          await this.notify.toAdmins('many_exits', `${e.name} left the office ${exits} times today`, `${e.employeeCode} has gone out ${exits} times today (limit ${rules.maxExitsPerDay}).`);
      } else if (insideNow && onBreak && lastBreak!.source === 'geofence') {
        await add('BREAK_END', 'auto');
        await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data: { longExitAlertAt: null } });
        action = 'break_end';
        const mins = Math.round((+inp.at - +lastBreak!.at) / 60000);
        await this.notify.toAdmins('zone_back', `${e.name} is back in the office`, `${e.employeeCode} came back at ${time} after ${mins} min.`);
        const asOut2 = (await loadRules(this.prisma, employeeId)).rules.exitIsCheckout && lastBreak!.method !== 'visit';
        await this.notify.toEmployee(employeeId, 'auto_break_end', asOut2 ? `Checked in again at ${time}` : 'Welcome back', asOut2 ? `Welcome back. You were out ${mins} min (not counted as work).` : `Break ended at ${time} (${mins} min).`);
        emit('BREAK_END');
      }
    } else if (insideNow && !inExtra && !afterEnd && +inp.at > +rec.checkOut && ((onBreak && lastBreak!.source === 'geofence') || (before?.zoneInside === false && before.zoneAt && +before.zoneAt >= +rec.checkOut))) {
      // Checked out during the shift, seen outside since then, and back now: the day goes on. The time out is an exit.
      // Or they were out when the day was closed (client visit over).
      // (Only after being seen outside, so checking out and staying at the desk does not check in again.)
      if (!onBreak) await this.prisma.attendanceEvent.create({ data: { recordId: rec.id, employeeId, type: 'BREAK_START', at: rec.checkOut, verify: VerifyStatus.VERIFIED, source: 'geofence', method: 'auto', offline: !!inp.offline } });
      await add('BREAK_END', 'auto');
      await this.prisma.attendanceRecord.update({ where: { id: rec.id }, data: { checkOut: null, longExitAlertAt: null, ...(rec.statusOverride ? {} : { status: AttendanceStatus.WORKING }) } });
      action = 'break_end';
      const mins = Math.round((+inp.at - +rec.checkOut) / 60000);
      await this.notify.toAdmins('zone_back', `${e.name} is back in the office`, `${e.employeeCode} came back at ${time}, ${mins} min after checking out. Checked in again automatically.`);
      await this.notify.toEmployee(employeeId, 'auto_break_end', `Checked in again at ${time}`, `Welcome back. You were out ${mins} min (not counted as work).`);
      emit('BREAK_END');
    } else if (insideNow && !inExtra && afterEnd && local.minutes < (await this.extraEnd(rec)) && (await this.leave.setting('extraHoursEnabled', true))) {
      await add('EXTRA_IN', 'auto');
      action = 'extra_start';
      await this.notify.toAdmins('extra_start', `${e.name} came back after the shift`, `${e.employeeCode} is back in the office at ${time}. Counting extra hours.`);
      await this.notify.toEmployee(employeeId, 'extra_start', 'Extra hours started', `You are back in the office at ${time}. This time counts as extra hours.`);
      emit('EXTRA_IN');
    } else if (leaving && inExtra) {
      await add('EXTRA_OUT', 'auto');
      const r2 = await this.finalize(rec.id, rec.checkOut);
      action = 'extra_end';
      await this.notify.toAdmins('extra_end', `${e.name} left after extra hours`, `${e.employeeCode} left at ${time}. Extra hours today: ${r2.extraMinutes} min.`);
      await this.notify.toEmployee(employeeId, 'extra_end', 'Extra hours recorded', `You left at ${time}. Extra hours today: ${Math.floor(r2.extraMinutes / 60)}h ${r2.extraMinutes % 60}m.`);
      emit('EXTRA_OUT');
    }
    const verifyReturn = askReturn && (action === 'break_end' || action === 'extra_start');
    if (verifyReturn) await this.notify.toEmployee(employeeId, 'verify_return', 'Confirm you are back', `You came back at ${time}. Confirm with fingerprint, face or selfie. Your time is already counting.`);
    return { action, inside: insideNow, outsideM: out == null ? null : Math.round(out), confidence, verifyReturn, retryMinutes: det.retryMinutes };
  }

  /**
   * Every minute: entries / exits still waiting whose phone went quiet. A return is accepted after its waiting time. An
   * exit seen only once waits three times as long (at least 10 min) for another report, then counts from the moment it
   * was seen and is flagged for the admin. A GPS or internet gap alone never checks anyone out.
   */
  @Cron('* * * * *')
  async confirmPending(now = new Date()) {
    const list = await this.prisma.presence.findMany({ where: { pendingAt: { not: null, gte: new Date(+now - 864e5) } }, include: { employee: { include: { office: true, shift: true } } } });
    let n = 0;
    for (const p of list) {
      const det = resolveDetection(p.employee.office?.detection, p.employee.shift?.detection);
      const wait = p.pendingKind === 'EXIT' ? Math.max(10, det.exitConfirmMinutes * 3) : det.entryConfirmMinutes;
      if (+now < +p.pendingAt! + wait * 60e3) continue;
      if (p.zoneInside !== (p.pendingKind === 'ENTRY')) { await this.prisma.presence.update({ where: { id: p.id }, data: { pendingKind: null, pendingAt: null } }); continue; }
      await this.zone(p.employeeId, { at: p.pendingAt!, latitude: p.zoneLat ?? undefined, longitude: p.zoneLng ?? undefined, accuracyM: p.zoneAccuracyM ?? undefined, inside: !!p.zoneInside, confirmed: p.pendingKind === 'EXIT' ? 'unsure' : 'sure' }).catch(e => console.error('confirmPending failed', e));
      n++;
    }
    return n;
  }

  /** Notes something uncertain about a day for the admin (once per day and kind). Attendance is not changed by it. */
  async flag(employeeId: string, date: Date, kind: string, detail: string) {
    try {
      const where = { employeeId_date_kind: { employeeId, date, kind } };
      if (await this.prisma.attendanceException.findUnique({ where })) return;
      await this.prisma.attendanceException.create({ data: { employeeId, date, kind, detail } });
      const e = await this.prisma.employee.findUnique({ where: { id: employeeId }, select: { name: true, employeeCode: true } });
      await this.notify.toAdmins('attendance_review', `Please check: ${e?.name}`, `${e?.employeeCode}: ${detail}`);
    } catch (err) { console.error('flag failed', kind, err); }
  }
  private async clearFlag(employeeId: string, date: Date, kind: string) {
    try { await this.prisma.attendanceException.deleteMany({ where: { employeeId, date, kind, status: 'OPEN' } }); } catch (err) { console.error('clearFlag failed', kind, err); }
  }

  /** The employee confirms an automatic return with fingerprint / face / selfie: the latest unconfirmed one(s) of the day. */
  async verifyReturn(employeeId: string, inp: { method?: 'biometric' | 'selfie'; photo?: Express.Multer.File }) {
    const e = await this.employee(employeeId);
    const vm = e.shift?.verifyMethod || 'EITHER', method = inp.photo ? 'selfie' : inp.method;
    if (!method || method === 'selfie' && !inp.photo) throw new BadRequestException('Confirm with fingerprint, face or a selfie');
    if (vm === 'SELFIE' && method !== 'selfie') throw new BadRequestException('A selfie is required');
    if (vm === 'BIOMETRIC' && method !== 'biometric') throw new BadRequestException('Fingerprint or face confirmation is required');
    const date = dateOnly(workDay(new Date(), e.office?.timezone || 'Asia/Kolkata', e.shift).date);
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } }, include: { events: { where: { verify: 'UNVERIFIED', type: { in: ['BREAK_END', 'EXTRA_IN'] } }, orderBy: { at: 'desc' } } } });
    if (!rec?.events.length) return { ok: true, confirmed: 0 };
    await this.prisma.attendanceEvent.updateMany({ where: { id: { in: rec.events.map(x => x.id) } }, data: { verify: VerifyStatus.VERIFIED, confirmedAt: new Date() } });
    if (inp.photo) await this.savePhoto(rec.events[0].id, inp.photo);
    await this.clearFlag(employeeId, date, 'RETURN_NOT_CONFIRMED');
    this.notify.emitAdmins('attendance', { employeeId, type: 'VERIFY_RETURN', at: new Date() });
    return { ok: true, confirmed: rec.events.length };
  }

  /** The phone says its location is off or not allowed during working hours. */
  async locationProblem(employeeId: string, issue: 'GPS_OFF' | 'PERMISSION') {
    const e = await this.employee(employeeId), l = workDay(new Date(), e.office?.timezone || 'Asia/Kolkata', e.shift), { start, end } = shiftTimes(e.shift);
    if (l.minutes < start || l.minutes >= end || e.shift?.weeklyOffDays.includes(l.dow)) return { ok: true };
    await this.flag(employeeId, dateOnly(l.date), 'LOCATION_OFF', issue === 'GPS_OFF' ? 'Location (GPS) is turned off on the phone.' : 'The app is not allowed to use location all the time.');
    return { ok: true };
  }

  /** Where they are right now: in the office, at a client, out, on a break, extra hours or checked out. Null = another day, or not checked in. */
  async whereNow(rec: { employeeId: string; date: Date; checkIn: Date | null; checkOut: Date | null; events: any[] } | null, shift: any, tz: string, now = new Date()) {
    const day = rec?.date.toISOString().slice(0, 10);
    if (!rec?.checkIn || workDay(now, tz, shift).date !== day) return null;
    const visits = await this.prisma.clientVisit.findMany({ where: { employeeId: rec.employeeId, date: rec.date, status: { in: ['APPROVED', 'PENDING'] } }, orderBy: { fromAt: 'asc' } });
    return liveStatus(rec, rec.events, visits, zonedTime(day!, shiftTimes(shift).end, tz), now);
  }

  /** The day's separate sessions: normal, client visits and additional time. */
  async sessions(rec: { employeeId: string; date: Date; checkIn: Date | null; checkOut: Date | null; events: any[] }, shift: any, tz: string, now = new Date()) {
    if (!rec.checkIn) return [];
    const visits = await this.prisma.clientVisit.findMany({ where: { employeeId: rec.employeeId, date: rec.date, status: 'APPROVED' } });
    return sessionsOf(rec, rec.events, zonedTime(rec.date.toISOString().slice(0, 10), shiftTimes(shift).end, tz), shift?.exitDelayMinutes ?? 15, now, visits);
  }

  /** Every 15 min: returns not confirmed for 30 min are shown to the admin (the time still counts). */
  @Cron('*/15 * * * *')
  async flagUnconfirmed(now = new Date()) {
    const evs = await this.prisma.attendanceEvent.findMany({ where: { verify: 'UNVERIFIED', type: { in: ['BREAK_END', 'EXTRA_IN'] }, at: { gte: new Date(+now - 2 * 864e5), lte: new Date(+now - 30 * 60e3) } }, include: { record: { select: { date: true } }, employee: { include: { office: true } } } });
    for (const x of evs) await this.flag(x.employeeId, x.record.date, 'RETURN_NOT_CONFIRMED', `Came back at ${new Intl.DateTimeFormat('en-IN', { timeZone: x.employee.office?.timezone || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(x.at)} and did not confirm with fingerprint or face. The time is counted.`);
    return evs.length;
  }

  /** Office WiFi match for an office ("bssid" / "ip" / null). */
  async officeWifi(officeId: string, inp: { bssid?: string | null; ip?: string | null; offline?: boolean }) {
    const wifis = await this.prisma.officeWifi.findMany({ where: { officeId }, select: { bssid: true, publicIp: true } });
    return wifiMatch(wifis, inp);
  }

  /**
   * The app asks "am I on office WiFi?" when it opens. Also:
   * - remembers the network if GPS says the phone is inside the office area, so the admin can add it in one tap;
   * - on office WiFi and not checked in yet: a push to all the employee's devices, "check in now".
   */
  async wifiStatus(employeeId: string, inp: { ssid?: string; bssid?: string; ip?: string | null; latitude?: number; longitude?: number }) {
    const e = await this.employee(employeeId);
    if (!e.office) return { configured: false, match: null, anywhere: e.anywhereAccess };
    const configured = (await this.prisma.officeWifi.count({ where: { officeId: e.office.id } })) > 0;
    const match = await this.officeWifi(e.office.id, inp);
    const geo = e.office.geofence;
    const insideGps = geo && inp.latitude != null && inp.longitude != null ? outsideBy(geo, inp.latitude, inp.longitude) <= 0 : false;
    const bssid = normBssid(inp.bssid);
    if (insideGps && (bssid || inp.ip)) {
      const key = bssid || `ip:${inp.ip}`;
      const ssid = inp.ssid?.slice(0, 64) || null;
      await this.prisma.wifiSighting.upsert({
        where: { officeId_key: { officeId: e.office.id, key } },
        create: { officeId: e.office.id, key, ssid, bssid, publicIp: inp.ip || null, employeeId },
        update: { seenAt: new Date(), count: { increment: 1 }, employeeId, ...(ssid ? { ssid } : {}), ...(inp.ip ? { publicIp: inp.ip } : {}) },
      }).catch(() => null);
    }
    if (match) {
      const tz = e.office.timezone, date = dateOnly(workDay(new Date(), tz, e.shift).date);
      const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } } });
      const sent = await this.prisma.notification.count({ where: { employeeId, type: 'wifi_arrived', createdAt: { gte: new Date(Date.now() - 12 * 3600e3) } } });
      if (!rec?.checkIn && !sent) await this.notify.toEmployee(employeeId, 'wifi_arrived', `You are at ${e.office.name}`, 'Connected to the office WiFi. Open RarevoAtt and confirm your check-in with fingerprint / Face ID.');
    }
    return { configured, match, anywhere: e.anywhereAccess };
  }

  /** Minute of the day additional hours stop: setting extraHoursEndTime, or midnight for someone who came late or is below the full hours. */
  private async extraEnd(r: { lateMinutes: number; shortHours: boolean; status: string }) {
    if ((r.lateMinutes > 0 || r.shortHours || r.status === 'HALF_DAY') && (await this.leave.setting<any>('lateCoverEvening', true)) !== false) return 1440;
    return hm(String(await this.leave.setting<any>('extraHoursEndTime', '20:00')) || '20:00');
  }

  /** Minutes without a GPS / office WiFi report after which the phone counts as gone (setting, default 30). */
  async gpsStaleMinutes() {
    const n = Number(await this.leave.setting('extraHoursGpsMinutes', 30));
    return n > 0 ? n : 30;
  }

  /**
   * Additional hours of a record that are still running: when they started and the last time the phone was seen in
   * the office (GPS or office WiFi, never before the start). Null when none are running.
   */
  async openExtra(recordId: string) {
    const rec = await this.prisma.attendanceRecord.findUnique({ where: { id: recordId }, include: { events: { where: { type: { in: ['EXTRA_IN', 'EXTRA_OUT'] } }, orderBy: { at: 'desc' }, take: 1 } } });
    if (!rec || rec.events[0]?.type !== 'EXTRA_IN') return null;
    const start = rec.events[0].at;
    const p = await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId: rec.employeeId, date: rec.date } } });
    const seen = p?.zoneAt && +p.zoneAt >= +start ? p.zoneAt : null;
    return { rec, start, lastInside: p?.zoneInside !== false && seen ? seen : start, leftAt: p?.zoneInside === false && seen ? seen : null };
  }

  /** Ends running additional hours at `at` (never before they started) with an EXTRA_OUT event and recomputes the day. */
  async closeExtra(recordId: string, at: Date, method: string) {
    const x = await this.openExtra(recordId);
    if (!x) throw new ConflictException('Additional hours are not running');
    const end = new Date(Math.max(+x.start, +at));
    await this.prisma.attendanceEvent.create({ data: { recordId, employeeId: x.rec.employeeId, type: 'EXTRA_OUT', at: end, verify: VerifyStatus.MANUAL, source: 'system', method } });
    const rec = await this.finalize(recordId, x.rec.checkOut!);
    this.notify.emitAdmins('attendance', { employeeId: x.rec.employeeId, type: 'EXTRA_OUT', at: end, record: rec });
    return { rec, at: end };
  }

  /**
   * Every 5 min, additional hours that are still running (Android and web app alike):
   * - the phone reported leaving: they end at the time it left;
   * - no GPS / office WiFi report for `extraHoursGpsMinutes` (default 30): they end at the last report from the
   *   office (only the time the phone confirmed counts);
   * - the end time (setting extraHoursEndTime, default 20:00) or the next day: they end there at the latest.
   *   Someone who came late or is below the full hours can make up the time until midnight (setting lateCoverEvening).
   */
  @Cron('*/5 * * * *')
  async endExtraHours(now = new Date()) {
    const stale = (await this.gpsStaleMinutes()) * 60e3;
    const open = await this.prisma.attendanceRecord.findMany({
      where: { checkOut: { not: null }, date: { gte: new Date(+now - 3 * 864e5) }, events: { some: { type: 'EXTRA_IN' } } },
      include: { events: { where: { type: { in: ['EXTRA_IN', 'EXTRA_OUT'] } }, orderBy: { at: 'desc' }, take: 1 }, employee: { include: { office: true } } },
    });
    let ended = 0;
    for (const r of open) {
      if (r.events[0]?.type !== 'EXTRA_IN') continue;
      const x = await this.openExtra(r.id);
      if (!x) continue;
      const tz = r.employee.office?.timezone || 'Asia/Kolkata', l = localParts(now, tz);
      const day = r.date.toISOString().slice(0, 10);
      const endAt = await this.extraEnd(r);
      const cutoff = zonedTime(day, l.date > day ? Math.max(endAt, 23 * 60 + 59) : endAt, tz);
      let at: Date, note: string;
      if (x.leftAt) { at = x.leftAt; note = 'lost'; }
      else if (+now - +x.lastInside >= stale) { at = x.lastInside; note = 'no_location'; }
      else if (l.date > day || l.minutes >= endAt) { at = cutoff; note = 'end_time'; }
      else continue;
      if (+at > +cutoff) at = cutoff;
      const { rec, at: end } = await this.closeExtra(r.id, at, note);
      at = end;
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(at);
      await this.notify.toEmployee(r.employeeId, 'extra_end', 'Additional hours ended', `${note === 'lost' ? 'You left the office' : note === 'no_location' ? 'No location from your phone in the office' : 'The day\'s limit was reached'}; counted until ${time}. Additional hours today: ${Math.floor(rec.extraMinutes / 60)}h ${rec.extraMinutes % 60}m.`);
      ended++;
    }
    return ended;
  }

  /**
   * Every 5 min: someone who reached the office but did not confirm check-in (fingerprint / face / selfie) within
   * the set minutes is checked in automatically at their arrival time, marked UNVERIFIED.
   * With setting mustVerifyCheckIn (on by default) nobody is checked in without confirming: they are reminded instead,
   * and the arrival is shown to the admin after an hour.
   * Setting autoCheckInMinutes (default 1 = right after arrival, 0 = off). Not on weekly offs, holidays, leave, or after the shift.
   */
  @Cron('*/5 * * * *')
  async autoCheckIns(now = new Date()) {
    const must = (await this.leave.setting<any>('mustVerifyCheckIn', true)) !== false;
    const after = must ? 10 : Number(await this.leave.setting<any>('autoCheckInMinutes', 1));
    if (!(after > 0)) return 0;
    const waiting = await this.prisma.presence.findMany({
      where: { stage: { in: ['ARRIVED', 'VERIFYING'] }, arrivedAt: { lte: new Date(+now - after * 60e3), gte: new Date(+now - 20 * 3600e3) }, employee: { active: true } },
      include: { employee: { include: { shift: true, office: true } } },
    });
    let done = 0;
    for (const p of waiting) {
      const e = p.employee, sh = e.shift, tz = e.office?.timezone || 'Asia/Kolkata';
      const arrived = workDay(p.arrivedAt, tz, sh), nowL = workDay(now, tz, sh);
      if (arrived.date !== nowL.date || +p.date !== +dateOnly(nowL.date)) continue; // only today's arrival
      if (sh?.weeklyOffDays.includes(nowL.dow)) continue;
      const part = await this.partLeave(e.id, p.date), { start, end } = workingSpan(shiftTimes(sh), part);
      if (nowL.minutes >= end) continue; // shift is over
      const date = p.date;
      if (await this.prisma.holiday.findUnique({ where: { date } })) continue;
      const leave = await this.prisma.leaveRequest.findFirst({ where: { employeeId: e.id, status: 'APPROVED', kind: { not: 'WFH' }, half: null, OR: [{ dates: { has: date } }, { dates: { isEmpty: true }, fromDate: { lte: date }, toDate: { gte: date } }] } });
      if (leave && !must) continue; // on leave: only asked, never checked in by itself
      const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: e.id, date } } });
      if (rec?.checkIn) { await this.prisma.presence.update({ where: { id: p.id }, data: { stage: 'CHECKED_IN' } }); continue; }
      const at = p.arrivedAt, local = workDay(at, tz, sh);
      if (must) {
        const clock = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(at), waited = +now - +at;
        const sent = await this.prisma.notification.findMany({ where: { employeeId: e.id, type: 'verify_checkin', createdAt: { gte: at } }, orderBy: { createdAt: 'desc' } });
        if (sent.length < 3 && (!sent[0] || +now - +sent[0].createdAt >= 20 * 60e3)) await this.notify.toEmployee(e.id, 'verify_checkin', leave ? 'On leave, but at the office?' : 'Confirm your check-in', leave ? `You reached the office at ${clock} on your leave day. Check in if you are working today: it counts as present and the leave is given back.` : `You reached the office at ${clock}. You are not checked in until you confirm with fingerprint, face or selfie.`);
        if (waited >= 60 * 60e3 && !leave) await this.flag(e.id, date, 'ARRIVED_NOT_CONFIRMED', `Reached the office at ${clock} but did not confirm the check-in.`);
        continue;
      }
      const lateMinutes = local.minutes - (start + (sh?.graceMinutes ?? 10)) > 0 ? local.minutes - start : 0;
      const record = await this.prisma.attendanceRecord.upsert({
        where: { employeeId_date: { employeeId: e.id, date } },
        create: { employeeId: e.id, officeId: e.officeId, date, checkIn: at, status: AttendanceStatus.WORKING, lateMinutes, arrivalLateMin: lateMinutes, ...part, verifyStatus: VerifyStatus.UNVERIFIED },
        update: { checkIn: at, status: AttendanceStatus.WORKING, lateMinutes, arrivalLateMin: lateMinutes, ...part, verifyStatus: VerifyStatus.UNVERIFIED, officeId: e.officeId },
      });
      await this.prisma.attendanceEvent.create({ data: { recordId: record.id, employeeId: e.id, type: 'CHECK_IN', at, arrivedAt: at, latitude: p.latitude, longitude: p.longitude, distanceM: p.distanceM, verify: VerifyStatus.UNVERIFIED, source: 'system', method: 'auto' } });
      await this.prisma.presence.update({ where: { id: p.id }, data: { stage: 'CHECKED_IN', method: null, stageAt: now } });
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(at);
      await this.notify.toEmployee(e.id, 'auto_checkin', `Checked in automatically at ${time}`, `You reached the office at ${time} and were checked in automatically. Tap Verify now in the app to confirm with fingerprint, face or selfie.`);
      await this.notify.toAdmins('auto_checkin', `${e.name} was checked in automatically`, `${e.employeeCode} reached the office at ${time} and did not confirm within ${after} min. Marked "not verified".`);
      this.notify.emitAdmins('attendance', { employeeId: e.id, employeeCode: e.employeeCode, name: e.name, type: 'CHECK_IN', at, record });
      done++;
    }
    return done;
  }

  /** Every 5 min: an approved client visit after the check-out is over: the day is counted again with its time. */
  @Cron('*/5 * * * *')
  async countLaterVisits(now = new Date()) {
    const list = await this.prisma.clientVisit.findMany({ where: { status: 'APPROVED', date: { gte: new Date(+now - 2 * 864e5) }, toAt: { lte: now } } });
    let n = 0;
    for (const v of list) {
      const r = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: v.employeeId, date: v.date } } });
      if (!r?.checkIn || !r.checkOut || +v.toAt <= +r.checkOut || r.statusOverride) continue;
      const d = await this.dayNumbers(r, now);
      if (!d || d.workMinutes === r.workMinutes || (await this.openExtra(r.id))) continue;
      await this.recompute(r.id); n++;
    }
    return n;
  }

  /** Every 5 min: an employee who left the office area longer than the rules allow gets one alert (admins too). */
  @Cron('*/5 * * * *')
  async exitAlerts(now = new Date()) {
    if (!(await this.leave.setting('alertLongExit', true))) return 0;
    const open = await this.prisma.attendanceRecord.findMany({
      where: { checkIn: { not: null }, checkOut: null, wfh: false },
      include: { events: { where: { type: { in: ['BREAK_START', 'BREAK_END'] } }, orderBy: { at: 'desc' }, take: 1 }, employee: { include: { office: true } } },
    });
    let sent = 0;
    for (const r of open) {
      const last = r.events[0];
      if (!last || last.type !== 'BREAK_START' || last.source !== 'geofence' || last.method === 'visit' || r.leaveHalf === 'SECOND') continue;
      if (r.longExitAlertAt && +r.longExitAlertAt >= +last.at) continue;
      const { rules } = await loadRules(this.prisma, r.employeeId);
      if (rules.maxExitMinutes == null) continue;
      const mins = Math.round((+now - +last.at) / 60000);
      if (mins < rules.maxExitMinutes || (await this.activeVisit(r.employeeId, now))) continue; // at a client, also when asked for after leaving
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: r.employee.office?.timezone || 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }).format(last.at);
      await this.prisma.attendanceRecord.update({ where: { id: r.id }, data: { longExitAlertAt: now } });
      await this.notify.toAdmins('long_exit', `${r.employee.name} is out of the office for ${mins} min`, `${r.employee.employeeCode} left at ${time} and is not back yet (limit ${rules.maxExitMinutes} min).`);
      await this.notify.toEmployee(r.employeeId, 'long_exit', 'You are out of the office too long', `You left at ${time} (${mins} min ago). The limit is ${rules.maxExitMinutes} min; extra break is cut from your working hours.`);
      sent++;
    }
    return sent;
  }

  /** Web app (iPhone) only reports while it is open: alert admins once when a checked-in employee's phone goes quiet in shift hours. */
  async locationGaps(now = new Date()) {
    const gap = Number(await this.leave.setting('locationGapMinutes', 30));
    if (!(gap > 0)) return;
    const open = await this.prisma.attendanceRecord.findMany({
      where: { checkIn: { not: null }, checkOut: null, employee: { devices: { some: { active: true, platform: 'WEB' } } } },
      include: { employee: { include: { shift: true, office: true } } },
    });
    for (const r of open) {
      const tz = r.employee.office?.timezone || 'Asia/Kolkata', l = workDay(now, tz, r.employee.shift), sh = r.employee.shift;
      if (!sh || l.minutes >= shiftTimes(sh).end || l.date !== r.date.toISOString().slice(0, 10)) continue;
      const p = await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId: r.employeeId, date: r.date } } });
      const last = p?.zoneAt || r.checkIn!;
      if (+now - +last < gap * 60e3 || p?.unknownAlertAt) continue;
      await this.prisma.presence.updateMany({ where: { employeeId: r.employeeId, date: r.date }, data: { unknownAlertAt: now } });
      const t = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(last);
      await this.notify.toAdmins('location_unknown', `No location from ${r.employee.name}`, `${r.employee.employeeCode} uses the web app and it has not sent a location since ${t} (app closed or phone locked). Leaving the office cannot be detected until it is opened again.`);
      await this.notify.toEmployee(r.employeeId, 'open_app', 'Keep RarevoAtt open', 'Open RarevoAtt so your attendance and breaks are recorded correctly.');
    }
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
   * once the shift end is more than `autoCheckoutAfterMinutes` (setting, default 0 = right at shift end) in the past, the day is
   * checked out at the shift end, or at the last recorded event if that is later.
   */
  async autoClose(now = new Date()) {
    const s = await this.prisma.setting.findUnique({ where: { key: 'autoCheckoutAfterMinutes' } });
    const after = Number(s?.value ?? 0);
    if (!(after >= 0)) return 0;
    const open = await this.prisma.attendanceRecord.findMany({
      where: { checkIn: { not: null }, checkOut: null },
      include: { events: { orderBy: { at: 'desc' }, take: 30 }, employee: { include: { shift: true, office: true } } },
    });
    let closed = 0;
    for (const r of open) {
      const sh = r.employee.shift, tz = r.employee.office?.timezone || 'Asia/Kolkata';
      const { end } = shiftTimes(sh); // a night shift ends the next day
      const shiftEnd = zonedTime(r.date.toISOString().slice(0, 10), end, tz);
      if (+now < +shiftEnd + after * 60e3) continue;
      const last = r.events[0]?.at;
      let at = last && +last > +shiftEnd ? last : shiftEnd;
      // Left the office during the shift and never came back: the time they left is the check-out time.
      // If an approved client visit covered that time, the visit counts as work until it ends (also after the shift end).
      const lastBreak = r.events.find(x => x.type === 'BREAK_START' || x.type === 'BREAK_END');
      let leftAt: Date | null = null;
      // At the shift end: an Android phone whose last report says it is in the office (GPS or office WiFi) keeps
      // working (the extra time counts) until it reports leaving, which checks them out, or midnight. The phone only
      // reports when it enters or leaves, so its last report is what counts. Not detected in the office (left, or no
      // location / WiFi report) = checked out automatically. The web app (iPhone) always closes at the shift end.
      const stillOpenExit = lastBreak?.type === 'BREAK_START' && lastBreak.source === 'geofence';
      if (!stillOpenExit) {
        const p = await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId: r.employeeId, date: r.date } } });
        const android = await this.prisma.deviceRegistration.count({ where: { employeeId: r.employeeId, active: true, platform: { not: 'WEB' } } });
        const sameDay = workDay(now, tz, sh).date === r.date.toISOString().slice(0, 10);
        // Still in the office only while the phone keeps reporting: no GPS / WiFi report for 30 min = gone.
        const fresh = p?.zoneAt && +now - +p.zoneAt < (await this.gpsStaleMinutes()) * 60e3;
        if (android && p?.zoneInside === true && sameDay && fresh) {
          // Still in the office: the normal shift is complete, the time from here on is additional.
          const told = await this.prisma.notification.count({ where: { employeeId: r.employeeId, type: 'shift_completed', createdAt: { gte: new Date(+now - 12 * 3600e3) } } });
          const dn = told ? null : await this.dayNumbers(r, now), left = dn ? Math.max(0, dn.targetMinutes - dn.workMinutes) : 0;
          if (!told) await this.notify.toEmployee(r.employeeId, 'shift_completed', left > 0 ? `Stay ${hmText(left)} more` : 'Shift completed', left > 0 ? `You have worked ${hmText(dn!.workMinutes)}. Stay ${hmText(left)} more (until 12 am) and today counts as a full day.` : 'You have completed your hours. No need to check out: time you stay longer is counted as extra until you leave.');
          continue;
        }
        if (android && (!p?.zoneAt || +p.zoneAt < +shiftEnd - 60 * 60e3)) await this.flag(r.employeeId, r.date, 'NO_LOCATION_AT_END', `No location from the phone at the shift end (last: ${p?.zoneAt ? new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(p.zoneAt) : 'none today'}). The day was closed at the shift end; the real leaving time is not known.`);
        if (android && p?.zoneInside && p.zoneAt && +p.zoneAt > +at) at = p.zoneAt; // last seen in the office
      }
      if (lastBreak?.type === 'BREAK_START' && lastBreak.source === 'geofence' && +lastBreak.at < +shiftEnd) {
        const visit = await this.prisma.clientVisit.findFirst({ where: { employeeId: r.employeeId, status: 'APPROVED', fromAt: { lte: shiftEnd }, toAt: { gt: lastBreak.at } }, orderBy: { toAt: 'desc' } });
        if (visit && +now < +visit.toAt) continue; // still at the client
        leftAt = lastBreak.at;
        at = visit ? visit.toAt : lastBreak.at;
      }
      await this.prisma.attendanceEvent.create({ data: { recordId: r.id, employeeId: r.employeeId, type: 'CHECK_OUT', at, verify: VerifyStatus.MANUAL, source: 'system', method: 'auto' } });
      const rec = await this.finalize(r.id, at);
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(at);
      const left = leftAt ? new Intl.DateTimeFormat('en-IN', { timeZone: tz, hour: '2-digit', minute: '2-digit' }).format(leftAt) : null;
      const why = left ? (+at === +leftAt! ? `You left the office at ${left} and did not come back.` : `You left at ${left} for an approved client visit.`) : 'You did not check out.';
      await this.notify.toEmployee(r.employeeId, 'auto_checkout', 'Checked out automatically', `${why} Your day was closed at ${time}.`);
      await this.notify.toAdmins('auto_checkout', `${r.employee.name} was checked out automatically`, `${r.employee.employeeCode} ${left ? `left at ${left} and did not come back` : 'did not check out'}; closed at ${time}.`);
      this.notify.emitAdmins('attendance', { employeeId: r.employeeId, type: 'CHECK_OUT', at, record: rec });
      closed++;
    }
    return closed;
  }

  /** Every 15 min: mark absences after shift end, remind about missing check-ins/outs, close forgotten check-outs. */
  @Cron('*/15 * * * *')
  async sweep() {
    await this.autoClose().catch(err => console.error('autoClose failed', err));
    await this.locationGaps().catch(err => console.error('locationGaps failed', err));
    const emps = await this.prisma.employee.findMany({ where: { active: true, officeId: { not: null } }, include: { office: true, shift: true } });
    for (const e of emps) {
      const tz = e.office!.timezone, l = workDay(new Date(), tz, e.shift), date = dateOnly(l.date);
      const s = e.shift; if (!s || s.weeklyOffDays.includes(l.dow)) continue;
      if (e.joinedAt && localParts(e.joinedAt, tz).date > l.date) continue; // has not joined yet: no reminders, not absent
      const rec = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: e.id, date } } });
      const holiday = await this.prisma.holiday.findUnique({ where: { date } });
      if (holiday) { if (!rec) await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: 'HOLIDAY' } }); continue; }
      const leave = await this.prisma.leaveRequest.findFirst({ where: { employeeId: e.id, status: 'APPROVED', half: null, OR: [{ dates: { has: date } }, { dates: { isEmpty: true }, fromDate: { lte: date }, toDate: { gte: date } }] } });
      // Work from home with check-in: a normal working day (they check in from home; no check-in = absent).
      const wfhCheckIn = leave?.kind === 'WFH' && (await loadRules(this.prisma, e.id)).rules.wfhRequiresCheckIn;
      if (leave && !wfhCheckIn) { if (!rec) await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: leave.kind === 'WFH' ? 'WFH' : 'LEAVE', leaveDeduct: leave.kind !== 'WFH' && leave.lopDates.some(d => +d === +date) ? 'LOP' : null } }); continue; }
      const part = await this.partLeave(e.id, date), { start } = workingSpan(shiftTimes(s), part), { end } = shiftTimes(s);
      // Web app users can't get reminders scheduled on the phone: send "time to check in" at shift start.
      if (!rec && l.minutes >= start && l.minutes < start + 15) {
        const web = await this.prisma.deviceRegistration.count({ where: { employeeId: e.id, active: true, platform: 'WEB' } });
        const sent = (web || e.anywhereAccess) && await this.prisma.notification.count({ where: { employeeId: e.id, type: 'shift_start', createdAt: { gte: new Date(Date.now() - 12 * 3600e3) } } });
        if ((web || e.anywhereAccess) && !sent) await this.notify.toEmployee(e.id, 'shift_start', 'Time to check in', `Your shift starts at ${s.startTime}. Open RarevoAtt to check in.`);
      }
      if (!rec && l.minutes >= start + s.lateAfterMinutes + 60 && l.minutes < start + s.lateAfterMinutes + 75)
        await this.notify.toAdmins('no_attendance', `${e.name} has not recorded attendance`, `${e.employeeCode} has not checked in today.`);
      if (!rec && l.minutes >= end + 60) {
        // Absent: uses one leave if this month still allows it, otherwise loss of pay.
        const deduct = await this.leave.absenceDeduct(e.id, date);
        await this.prisma.attendanceRecord.create({ data: { employeeId: e.id, officeId: e.officeId, date, status: 'ABSENT', leaveDeduct: deduct, ...part } });
        await this.notify.toEmployee(e.id, 'absent', 'Marked absent today', deduct === 'LEAVE' ? 'No attendance today. One leave was used from your balance.' : 'No attendance today and no leave left this month: counted as loss of pay.');
        await this.notify.toAdmins('absent', `${e.name} marked absent`, `${e.employeeCode}: ${deduct === 'LEAVE' ? 'one leave used' : 'loss of pay (no leave left this month)'}.`);
      }
      if (rec?.checkIn && !rec.checkOut && l.minutes >= end + 30 && l.minutes < end + 45)
        await this.notify.toEmployee(e.id, 'checkout_reminder', 'Check-out reminder', 'Your shift has ended. Remember to check out.');
    }
  }
}
