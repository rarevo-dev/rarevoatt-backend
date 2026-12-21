import { BadRequestException, Body, Controller, Delete, Get, NotFoundException, Param, Post, Query, Res, UploadedFile, UseInterceptors, ForbiddenException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import * as path from 'path';
import { EventType } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User, employeeScope } from '../common/auth.guard';
import { AttendanceService, PresenceStage, UPLOAD_DIR, deviceTime } from './attendance.service';
import { companyRules, forDay, lateBalance, loadRules, overtimeOf, resolveRules, afterShiftOf, beforeShiftOf, leaveTime } from './rules';
import { resolveDetection } from './detection';
import { calendarLeaves } from '../leave/leave.service';
import { WebAuthnService } from '../web/web.controller';
import { dateOnly, localParts, shiftTimes, workDay, zonedTime } from '../common/time';
import { audit } from '../common/audit';
import { zoneForApp } from '../common/zone';
import { Request } from 'express';
import { Req } from '@nestjs/common';
import { clientIp } from '../common/wifi';
import { MonthService } from './month.service';

export function rangeFor(q: { range?: string; from?: string; to?: string; period?: string }, tz = 'Asia/Kolkata') {
  // period: one month ("YYYY-MM") or year ("YYYY")
  if (/^20\d{2}(-(0[1-9]|1[0-2]))?$/.test(q.period || '')) { const [y, m] = q.period!.split('-').map(Number); return { gte: new Date(Date.UTC(y, m ? m - 1 : 0, 1)), lte: new Date(Date.UTC(y, m || 12, 0)) }; }
  const today = dateOnly(localParts(new Date(), tz).date);
  const d = (n: number) => new Date(+today + n * 864e5);
  switch (q.range) {
    case 'yesterday': return { gte: d(-1), lte: d(-1) };
    case 'week': return { gte: d(-((today.getUTCDay() + 6) % 7)), lte: today };
    case 'month': return { gte: new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)), lte: today };
    case 'custom': return { gte: dateOnly(q.from!), lte: dateOnly(q.to!) };
    default: return { gte: today, lte: today };
  }
}

/** Employee mobile endpoints */
@Kind('employee') @Controller('me/attendance')
export class MyAttendanceController {
  constructor(private svc: AttendanceService, private prisma: PrismaService, private webauthn: WebAuthnService, private months: MonthService) {}

  private async checkPasskey(u: Principal, photo: any, b: any) {
    // Web app: "fingerprint / Face ID" must carry the passkey signature, checked here (the native app's OS check is trusted).
    if (b.method === 'biometric' && !photo && u.kind === 'employee' && u.deviceId && b.source !== 'geofence') {
      const dev = await this.prisma.deviceRegistration.findUnique({ where: { employeeId_deviceId: { employeeId: u.id, deviceId: u.deviceId } }, select: { platform: true } });
      if (dev?.platform === 'WEB') {
        let resp: any; try { resp = typeof b.webauthn === 'string' ? JSON.parse(b.webauthn) : b.webauthn; } catch { resp = null; }
        if (!resp) throw new BadRequestException('Confirm with Face ID / fingerprint');
        await this.webauthn.verify(u, resp);
      }
    }
  }

  /** Confirms an automatic return ("you are back") with fingerprint / face / selfie. */
  @Post('verify-return') @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: 6 * 1024 * 1024 } }))
  async verifyReturn(@User() u: Principal, @UploadedFile() photo: Express.Multer.File, @Body() b: any) {
    await this.checkPasskey(u, photo, b || {});
    return this.svc.verifyReturn(u.id, { photo, method: b?.method === 'biometric' ? 'biometric' : undefined });
  }

  /** The phone reports that its location is off or not allowed. */
  @Post('location-problem')
  locationProblem(@User() u: Principal, @Body() b: any) {
    if (!['GPS_OFF', 'PERMISSION'].includes(b?.issue)) throw new BadRequestException('Unknown issue');
    return this.svc.locationProblem(u.id, b.issue);
  }

  @Post('punch') @UseInterceptors(FileInterceptor('photo', { limits: { fileSize: 6 * 1024 * 1024 } }))
  async punch(@User() u: Principal, @UploadedFile() photo: Express.Multer.File, @Body() b: any, @Req() req: Request) {
    if (!['CHECK_IN', 'CHECK_OUT', 'BREAK_START', 'BREAK_END', 'EXTRA_IN', 'EXTRA_OUT'].includes(b.type)) throw new BadRequestException('Unknown attendance type');
    await this.checkPasskey(u, photo, b);
    // Offline punches carry the capture time and the phone clock at send time, so a wrong phone clock is corrected.
    const offline = b.offline === 'true' || b.offline === true;
    const capturedAt = offline && b.capturedAt ? deviceTime(new Date(b.capturedAt), b.deviceNow ? new Date(b.deviceNow) : undefined) : undefined;
    if (capturedAt && isNaN(+capturedAt)) throw new BadRequestException('Invalid capture time');
    return this.svc.punch(u.id, { type: b.type as EventType, latitude: b.latitude != null ? +b.latitude : undefined, longitude: b.longitude != null ? +b.longitude : undefined, clientId: b.clientId, source: b.source === 'geofence' ? 'geofence' : 'app', photo, method: b.method === 'biometric' ? 'biometric' : b.method === 'selfie' ? 'selfie' : undefined, arrivedAt: b.arrivedAt ? new Date(b.arrivedAt) : undefined, at: capturedAt, offline: !!capturedAt,
      ssid: typeof b.ssid === 'string' ? b.ssid.slice(0, 64) : undefined, bssid: typeof b.bssid === 'string' ? b.bssid.slice(0, 32) : undefined, ip: clientIp(req), accuracyM: b.accuracyM != null && !isNaN(+b.accuracyM) ? +b.accuracyM : undefined, mocked: b.mocked === 'true' || b.mocked === true });
  }

  /** Live presence before check-in: ARRIVED / VERIFYING / CANCELLED / LEFT. Sent by the app as it happens (or later if offline). */
  @Post('presence')
  presence(@User() u: Principal, @Body() b: any) {
    const stage = String(b.stage || '').toUpperCase();
    if (!['ARRIVED', 'VERIFYING', 'CANCELLED', 'LEFT'].includes(stage)) throw new BadRequestException('Unknown stage');
    const offline = b.offline === true || b.offline === 'true';
    const at = b.at ? deviceTime(new Date(b.at), b.deviceNow ? new Date(b.deviceNow) : undefined) : new Date();
    if (isNaN(+at)) throw new BadRequestException('Invalid time');
    const num = (v: any) => (v == null || v === '' || isNaN(+v) ? undefined : +v);
    return this.svc.presence(u.id, { stage: stage as PresenceStage, at, latitude: num(b.latitude), longitude: num(b.longitude), method: b.method === 'biometric' ? 'biometric' : b.method === 'selfie' ? 'selfie' : undefined, offline });
  }

  /** Where the phone is after check-in: the server turns leaving/returning into breaks, check-out and extra hours. */
  @Post('zone')
  zone(@User() u: Principal, @Body() b: any, @Req() req: Request) {
    const offline = b.offline === true || b.offline === 'true';
    const at = b.at ? deviceTime(new Date(b.at), b.deviceNow ? new Date(b.deviceNow) : undefined) : new Date();
    if (isNaN(+at)) throw new BadRequestException('Invalid time');
    const num = (v: any) => (v == null || v === '' || isNaN(+v) ? undefined : +v);
    return this.svc.zone(u.id, { at, latitude: num(b.latitude), longitude: num(b.longitude), inside: typeof b.inside === 'boolean' ? b.inside : undefined, offline, clientId: typeof b.clientId === 'string' ? b.clientId.slice(0, 100) : undefined,
      bssid: typeof b.bssid === 'string' ? b.bssid.slice(0, 32) : undefined, ip: offline ? null : clientIp(req), accuracyM: num(b.accuracyM), mocked: b.mocked === true, wifiOnly: b.wifiOnly === true });
  }

  /** Is this phone on the office WiFi right now? The web app cannot read WiFi, so the server checks the internet IP. */
  @Get('wifi')
  wifi(@User() u: Principal, @Req() req: Request, @Query() q: any) {
    const num = (v: any) => (v == null || v === '' || isNaN(+v) ? undefined : +v);
    return this.svc.wifiStatus(u.id, { ssid: typeof q.ssid === 'string' ? q.ssid : undefined, bssid: typeof q.bssid === 'string' ? q.bssid : undefined, ip: clientIp(req), latitude: num(q.latitude), longitude: num(q.longitude) });
  }

  @Get('today')
  async today(@User() u: Principal) {
    const e = await this.prisma.employee.findUniqueOrThrow({ where: { id: u.id }, include: { office: { include: { geofence: true } }, shift: true } });
    const tz = e.office?.timezone || 'Asia/Kolkata';
    const date = dateOnly(workDay(new Date(), tz, e.shift).date);
    const [record, presence] = await Promise.all([
      this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: u.id, date } }, include: { events: { orderBy: { at: 'asc' } } } }),
      this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId: u.id, date } } }),
    ]);
    const [day, wfhReq, { rules }] = await Promise.all([record ? this.svc.dayNumbers(record) : null, this.svc.wfhOn(u.id, date), loadRules(this.prisma, u.id)]);
    // Geofence config for the device's native geofencing. wfhToday: check in / out from home today.
    // date: the working day (night shifts go on after midnight). returnToConfirm: came back by itself, not confirmed yet.
    const sessions = record ? await this.svc.sessions(record, e.shift, tz) : [];
    const returnToConfirm = record?.events.filter(x => x.verify === 'UNVERIFIED' && (x.type === 'BREAK_END' || x.type === 'EXTRA_IN')).at(-1)?.at ?? null;
    const overtime = record ? overtimeOf(record, rules) : null;
    // Checked out before the shift end: check in again (up to the admin's limit). Additional hours only start after it.
    const l = workDay(new Date(), tz, e.shift), shiftOver = l.minutes >= shiftTimes(e.shift).end, checkInsMax = await this.svc.maxCheckIns(), checkInsUsed = record?.checkIn ? this.svc.checkIns(record.events, e.shift) : 0;
    const checkInAgain = !!record?.checkOut && !shiftOver && (checkInsMax == null || checkInsUsed < checkInsMax);
    const onLeave = !record?.checkIn && !!(await this.svc.fullLeave(u.id, date)); // on leave today: checking in gives it back
    const now = await this.svc.whereNow(record, e.shift, tz);
    return { now, onLeave, shiftOver, checkInsMax, checkInsUsed, checkInAgain, date: date.toISOString().slice(0, 10), sessions, returnToConfirm, overtime, detection: resolveDetection(e.office?.detection, e.shift?.detection), record, presence, day, rules, anywhere: e.anywhereAccess, wfhToday: !!wfhReq && rules.wfhRequiresCheckIn, serverTime: new Date(), office: e.office && { id: e.office.id, name: e.office.name, timezone: tz, ...(zoneForApp(e.office.geofence) || {}) }, shift: e.shift };
  }

  @Get('calendar')
  calendar(@User() u: Principal, @Query('month') month: string) {
    return calendarFor(this.prisma, u.id, month, this.svc);
  }

  /** The employee's own month: totals and every day, the same numbers the admin sees. */
  @Get('month')
  async month(@User() u: Principal, @Query('month') month: string) {
    if (!/^20\d{2}-(0[1-9]|1[0-2])$/.test(month || '')) throw new BadRequestException('Choose the month');
    return (await this.months.report({ id: u.id }, month))[0] ?? null;
  }

  /** The employee's own week, month or year in hours: late, loss of pay, extra, day by day. */
  @Get('period')
  periodHours(@User() u: Principal, @Query('period') period: string, @Query('date') date?: string) { return this.months.period({ id: u.id }, period, date); }

  @Get('hours')
  hours(@User() u: Principal, @Query('period') period: string, @Query('date') date?: string) { return hoursFor(this.prisma, u.id, period, date); }

  @Get('history')
  history(@User() u: Principal) {
    return this.prisma.attendanceRecord.findMany({ where: { employeeId: u.id }, orderBy: { date: 'desc' }, take: 30 });
  }
}

export async function calendarFor(prisma: PrismaService, employeeId: string, month: string, svc?: AttendanceService) {
  const [y, m] = (month || new Date().toISOString().slice(0, 7)).split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1)), to = new Date(Date.UTC(y, m, 0));
  const [records, holidays, leaves, events, { rules }] = await Promise.all([
    prisma.attendanceRecord.findMany({ where: { employeeId, date: { gte: from, lte: to } }, include: { events: { select: { type: true, at: true, verify: true, source: true, method: true, photo: { select: { id: true, deleted: true } } } }, adjustments: { select: { id: true, fromAt: true, toAt: true, note: true } } } }),
    prisma.holiday.findMany({ where: { date: { gte: from, lte: to } } }),
    prisma.leaveRequest.findMany({ where: { employeeId, status: 'APPROVED', fromDate: { lte: to }, toDate: { gte: from } }, include: { leaveType: true } }),
    prisma.companyEvent.findMany({ where: { date: { gte: from, lte: to } }, orderBy: { date: 'asc' } }),
    loadRules(prisma, employeeId),
  ]);
  const [visits, emp] = svc ? await Promise.all([prisma.clientVisit.findMany({ where: { employeeId, date: { gte: from, lte: to }, status: 'APPROVED' } }), prisma.employee.findUnique({ where: { id: employeeId }, include: { shift: true, office: true } })]) : [[], null];
  const tz = emp?.office?.timezone || 'Asia/Kolkata';
  const after = (r: (typeof records)[number]) => afterShiftOf(r, r.events, visits.filter(v => +v.date === +r.date), r.adjustments ?? [], rules, zonedTime(r.date.toISOString().slice(0, 10), shiftTimes(emp?.shift).end, tz));
  const parts = (r: (typeof records)[number]) => svc?.partsOf(r, visits.filter(v => +v.date === +r.date), emp?.shift, emp?.office?.timezone || 'Asia/Kolkata', rules.minWorkMinutes) ?? [];
  const live = (await svc?.liveDays(records)) ?? new Map(); // still running: hours up to now
  const issues = await prisma.attendanceException.findMany({ where: { employeeId, date: { gte: from, lte: to } }, select: { date: true, kind: true, detail: true, status: true } }); // what the system was not sure about
  const where = new Map(await Promise.all(svc ? records.filter(r => +r.date >= Date.now() - 2 * 864e5).map(async r => [r.id, await svc.whereNow(r, emp?.shift, tz)] as const) : []));
  return { month: `${y}-${String(m).padStart(2, '0')}`, records: records.map(r0 => { const now = live.get(r0.id), r = now ? { ...r0, ...now } : r0, l = lateBalance(r, rules); return { ...r, live: !!now, now: where.get(r.id) ?? null, issues: issues.filter(x => +x.date === +r.date), lateMadeUp: l.madeUp, lateRemaining: l.remaining, overMinutes: overtimeOf(r, rules).counted, overtime: overtimeOf(r, rules), parts: parts(r), afterShift: now ? now.afterShift : after(r), beforeShift: now ? now.beforeShift : beforeShiftOf(r, r.events, visits.filter(v => +v.date === +r.date && v.status === 'APPROVED'), r.adjustments ?? [], rules, zonedTime(r.date.toISOString().slice(0, 10), shiftTimes(emp?.shift).start, tz)) }; }), holidays, leaves: calendarLeaves(leaves, from, to).map(l => ({ ...l, time: leaveTime(l as any, emp?.shift) })), events };
}


/**
 * Worked hours over a day / week (Mon–Sun) / month / year around `date`: totals, average per worked day,
 * office time (check-in to check-out) and one bar per day (per month for a year).
 */
export async function hoursFor(prisma: PrismaService, employeeId: string, period: string, date?: string) {
  const p = ['day', 'week', 'month', 'year'].includes(period) ? period : 'week';
  const ref = new Date((date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : new Date(Date.now() + 330 * 6e4).toISOString().slice(0, 10)) + 'T00:00:00Z');
  let from: Date, to: Date;
  if (p === 'day') { from = ref; to = ref; }
  else if (p === 'week') { from = new Date(+ref - ((ref.getUTCDay() + 6) % 7) * 864e5); to = new Date(+from + 6 * 864e5); }
  else if (p === 'month') { from = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth(), 1)); to = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() + 1, 0)); }
  else { from = new Date(Date.UTC(ref.getUTCFullYear(), 0, 1)); to = new Date(Date.UTC(ref.getUTCFullYear(), 11, 31)); }
  const recs = await prisma.attendanceRecord.findMany({ where: { employeeId, date: { gte: from, lte: to } }, orderBy: { date: 'asc' }, select: { date: true, checkIn: true, checkOut: true, workMinutes: true, breakMinutes: true, lateMinutes: true, status: true, leaveHalf: true, leaveWeight: true, needMinutes: true, overtimeStatus: true, overtimeDecidedMin: true } });
  const { rules } = await loadRules(prisma, employeeId);
  const now = Date.now();
  const office = (r: any) => (r.checkIn ? Math.max(0, Math.round(((r.checkOut ? +r.checkOut : now) - +r.checkIn) / 6e4)) : 0);
  const work = (r: any) => (r.checkIn && !r.checkOut ? Math.max(r.workMinutes || 0, 0) : r.workMinutes || 0);
  const buckets: { key: string; label: string; work: number; office: number; days: number }[] = [];
  if (p === 'year') for (let m = 0; m < 12; m++) buckets.push({ key: `${from.getUTCFullYear()}-${String(m + 1).padStart(2, '0')}`, label: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m], work: 0, office: 0, days: 0 });
  else for (let t = +from; t <= +to; t += 864e5) { const d = new Date(t); buckets.push({ key: d.toISOString().slice(0, 10), label: p === 'week' ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()] : String(d.getUTCDate()), work: 0, office: 0, days: 0 }); }
  let totalWork = 0, totalOffice = 0, days = 0, late = 0, overtime = 0, overtimePending = 0, breaks = 0, lateMinutes = 0, lateMadeUp = 0, lateRemaining = 0;
  for (const r of recs) {
    const k = r.date.toISOString().slice(0, p === 'year' ? 7 : 10);
    const b = buckets.find(x => x.key === k);
    const w = work(r), o = office(r);
    if (b) { b.work += w; b.office += o; if (r.checkIn) b.days++; }
    totalWork += w; totalOffice += o; breaks += r.breakMinutes || 0; const ot = overtimeOf(r, rules); overtime += ot.counted; if (ot.status === 'PENDING') overtimePending += ot.minutes;
    if (r.checkIn) days++;
    if (r.status === 'LATE') late++;
    const l = lateBalance(r, rules); lateMinutes += l.late; lateMadeUp += l.madeUp; lateRemaining += l.remaining;
  }
  return { period: p, from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10), totalWork, totalOffice, days, avgWork: days ? Math.round(totalWork / days) : 0, avgOffice: days ? Math.round(totalOffice / days) : 0, lateDays: late, lateMinutes, lateMadeUp, lateRemaining, overtime, overtimePending, breaks, buckets };
}

/** Late time of a month for every employee: total, made up by staying on, still remaining, and the late days. */
export async function lateMonthFor(prisma: PrismaService, where: any, month: string) {
  const [y, m] = month.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1)), to = new Date(Date.UTC(y, m, 0));
  const [emps, company] = await Promise.all([
    prisma.employee.findMany({
      where: { active: true, ...where }, orderBy: { name: 'asc' },
      select: { id: true, name: true, employeeCode: true, attendanceRules: true, shift: true,
        records: { where: { date: { gte: from, lte: to }, lateMinutes: { gt: 0 } }, orderBy: { date: 'asc' }, select: { date: true, status: true, checkIn: true, checkOut: true, workMinutes: true, lateMinutes: true, leaveHalf: true, leaveWeight: true, needMinutes: true } } },
    }),
    companyRules(prisma),
  ]);
  return { month, employees: emps.map(e => {
    const { rules } = resolveRules(e.shift, company, e.attendanceRules);
    const days = e.records.map(r => ({ date: r.date, checkIn: r.checkIn, checkOut: r.checkOut, workMinutes: r.workMinutes, ...lateBalance(r, rules) })).filter(d => d.late > 0);
    const sum = (k: 'late' | 'madeUp' | 'remaining') => days.reduce((t, d) => t + d[k], 0);
    return { id: e.id, name: e.name, employeeCode: e.employeeCode, lateDays: days.length, late: sum('late'), madeUp: sum('madeUp'), remaining: sum('remaining'), days };
  }) };
}

/** Admin endpoints */
@Kind('admin') @Controller('attendance')
export class AttendanceController {
  constructor(private svc: AttendanceService, private prisma: PrismaService) {}

  @Get('live')
  async live(@User() u: Principal) {
    const now = new Date(), today = dateOnly(localParts(now, 'Asia/Kolkata').date), days = { in: [today, new Date(+today - 864e5)] }; // night shifts: yesterday's day goes on
    const emps = await this.prisma.employee.findMany({
      where: { active: true, ...employeeScope(u) },
      include: {
        office: { select: { name: true, timezone: true } }, department: { select: { id: true, name: true } },
        shift: { select: { startTime: true, endTime: true, minWorkMinutes: true, weeklyOffDays: true, verifyMethod: true, breakMinutes: true, exitDelayMinutes: true } },
        records: { where: { date: days }, include: { events: { orderBy: { at: 'asc' }, select: { id: true, type: true, at: true, verify: true, distanceM: true, method: true, source: true, arrivedAt: true, offline: true, receivedAt: true, wifi: true, confidence: true, photo: { select: { id: true, deleted: true } } } } } },
        devices: { where: { active: true }, orderBy: { lastSeen: 'desc' }, take: 1, select: { platform: true, appVersion: true, model: true } },
        presences: { where: { date: days }, select: { date: true, stage: true, method: true, arrivedAt: true, stageAt: true, leftAt: true, distanceM: true, offline: true, zoneAt: true, zoneInside: true } },
      },
      orderBy: { name: 'asc' },
    });
    const open = await this.prisma.attendanceException.groupBy({ by: ['employeeId'], where: { status: 'OPEN', date: days }, _count: true });
    const issues = await this.prisma.attendanceException.findMany({ where: { status: 'OPEN', date: days }, select: { employeeId: true, kind: true, detail: true }, orderBy: { createdAt: 'desc' } });
    return Promise.all(emps.map(async e => {
      const tz = e.office?.timezone || 'Asia/Kolkata', today_ = workDay(now, tz, e.shift).date, isDay = (x: { date: Date }) => x.date.toISOString().slice(0, 10) === today_;
      const record = e.records.find(isDay) || null;
      const day = record?.checkIn ? await this.svc.dayNumbers({ ...record, employeeId: e.id, events: record.events.map(x => ({ type: x.type, at: x.at, source: x.source, method: x.method })) }) : null;
      return { id: e.id, name: e.name, employeeCode: e.employeeCode, photoUrl: e.photoUrl, designation: e.designation, office: e.office?.name, department: e.department, shift: e.shift, record, presence: e.presences.find(isDay) || null, day, now: await this.svc.whereNow(record && { ...record, employeeId: e.id }, e.shift, tz, now), toCheck: open.find(x => x.employeeId === e.id)?._count ?? 0, issues: issues.filter(x => x.employeeId === e.id).slice(0, 3), device: e.devices[0] ?? null,
        sessions: record ? await this.svc.sessions({ ...record, employeeId: e.id }, e.shift, tz, now) : [] };
    }));
  }

  /** 7 days of records for every employee in scope, for the weekly tracking grid. */
  /** Attendance of every employee for a date range (month / year views): only the fields the grid needs. */
  @Get('range')
  async range(@User() u: Principal, @Query('from') f: string, @Query('to') t: string, @Query('departmentId') departmentId?: string) {
    const ok = (d: any) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);
    if (!ok(f) || !ok(t) || f > t) throw new BadRequestException('Choose the dates');
    const from = dateOnly(f), to = dateOnly(t);
    if (+to - +from > 366 * 864e5) throw new BadRequestException('At most one year');
    const [emps, holidays] = await Promise.all([
      this.prisma.employee.findMany({
        where: { active: true, ...employeeScope(u), departmentId: departmentId || undefined },
        select: { id: true, name: true, employeeCode: true, photoUrl: true, joinedAt: true, department: { select: { name: true } }, shift: true, attendanceRules: true,
          records: { where: { date: { gte: from, lte: to } }, select: { date: true, status: true, checkIn: true, checkOut: true, workMinutes: true, lateMinutes: true, wfh: true, leaveDeduct: true, extraMinutes: true, leaveHalf: true, leaveWeight: true, needMinutes: true, overtimeStatus: true, overtimeDecidedMin: true } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.holiday.findMany({ where: { date: { gte: from, lte: to } }, select: { date: true, name: true } }),
    ]);
    // Approved leave days, also those still to come (only the chosen dates).
    const leaves = calendarLeaves(await this.prisma.leaveRequest.findMany({ where: { employeeId: { in: emps.map(e => e.id) }, status: 'APPROVED', kind: { not: 'WFH' }, fromDate: { lte: to }, toDate: { gte: from } }, select: { employeeId: true, dates: true, fromDate: true, toDate: true, half: true } }), from, to);
    const company = await companyRules(this.prisma);
    const leaveDates = new Map<string, string[]>(), halfDates = new Map<string, string[]>();
    for (const l of leaves) (l.half ? halfDates : leaveDates).set(l.employeeId, [...((l.half ? halfDates : leaveDates).get(l.employeeId) || []), l.fromDate.toISOString().slice(0, 10)]);
    return { from, to, holidays, employees: emps.map(e => ({ leaveDates: leaveDates.get(e.id) || [], halfDates: halfDates.get(e.id) || [], startedOn: localParts(e.joinedAt, 'Asia/Kolkata').date, id: e.id, name: e.name, employeeCode: e.employeeCode, photoUrl: e.photoUrl, department: e.department?.name, weeklyOffDays: e.shift?.weeklyOffDays ?? [0], minWorkMinutes: e.shift?.minWorkMinutes ?? 480,
      records: e.records.map(r => { const { rules } = resolveRules(e.shift, company, e.attendanceRules), o = overtimeOf(r, rules); return { ...r, lateRemaining: lateBalance(r, rules).remaining, overMinutes: o.counted, overPending: o.status === 'PENDING' ? o.minutes : 0, needMinutes: forDay(rules, r).minWorkMinutes }; }) })) };
  }

  @Get('week')
  async week(@User() u: Principal, @Query('start') start: string, @Query('departmentId') departmentId?: string) {
    const from = dateOnly(start || localParts(new Date(), 'Asia/Kolkata').date);
    const to = new Date(+from + 6 * 864e5);
    const [emps, holidays] = await Promise.all([
      this.prisma.employee.findMany({
        where: { active: true, ...employeeScope(u), departmentId: departmentId || undefined },
        include: { department: { select: { name: true } }, shift: { select: { weeklyOffDays: true, minWorkMinutes: true } }, records: { where: { date: { gte: from, lte: to } } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.holiday.findMany({ where: { date: { gte: from, lte: to } } }),
    ]);
    return { from, to, holidays, employees: emps.map(e => ({ id: e.id, name: e.name, employeeCode: e.employeeCode, photoUrl: e.photoUrl, department: e.department?.name, weeklyOffDays: e.shift?.weeklyOffDays ?? [0], minWorkMinutes: e.shift?.minWorkMinutes ?? 480, records: e.records })) };
  }

  @Get('records')
  records(@User() u: Principal, @Query() q: any) {
    return this.prisma.attendanceRecord.findMany({
      where: {
        date: rangeFor(q),
        status: q.status || undefined,
        officeId: q.officeId || undefined,
        employeeId: q.employeeId || undefined,
        employee: { ...employeeScope(u), departmentId: q.departmentId || undefined },
      },
      include: { employee: { select: { name: true, employeeCode: true, department: { select: { name: true } } } }, office: { select: { name: true } }, events: { select: { id: true, type: true, at: true, verify: true, distanceM: true, method: true, offline: true, receivedAt: true, wifi: true, photo: { select: { id: true, deleted: true } } } } },
      orderBy: [{ date: 'desc' }, { checkIn: 'asc' }],
      take: q.period ? undefined : 1000,
    });
  }

  @Get('hours/:employeeId')
  async hours(@User() u: Principal, @Param('employeeId') id: string, @Query('period') period: string, @Query('date') date?: string) {
    if (!(await this.prisma.employee.findFirst({ where: { id, ...employeeScope(u) } }))) throw new NotFoundException();
    return hoursFor(this.prisma, id, period, date);
  }

  /**
   * Attendance summary for one date and the active filters (employee, department, name/ID search).
   * Each employee is counted once, by priority: Present (incl. late, half day, WFH, working) > On leave > Absent >
   * Holiday / Weekly off / Not yet (today before the shift ends) / No record (before data starts). Only employees who
   * were active and had joined by that date count.
   */
  @Get('summary')
  async summary(@User() u: Principal, @Query() q: { date?: string; employeeId?: string; departmentId?: string; search?: string }) {
    const tz = 'Asia/Kolkata', todayL = localParts(new Date(), tz);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(q.date || '') ? q.date! : todayL.date;
    const d = dateOnly(date), dayEnd = new Date(+d + 864e5);
    const search = (q.search || '').trim();
    const emps = await this.prisma.employee.findMany({
      where: {
        ...employeeScope(u), active: true, joinedAt: { lt: dayEnd },
        id: q.employeeId || undefined, departmentId: q.departmentId || undefined,
        ...(search ? { OR: [{ name: { contains: search, mode: 'insensitive' } }, { employeeCode: { contains: search, mode: 'insensitive' } }] } : {}),
      },
      select: { id: true, shift: { select: { endTime: true, weeklyOffDays: true } } },
    });
    const ids = emps.map(e => e.id);
    const [records, leaves, holiday] = await Promise.all([
      this.prisma.attendanceRecord.findMany({ where: { date: d, employeeId: { in: ids } }, select: { employeeId: true, status: true, checkIn: true, wfh: true, leaveDeduct: true } }),
      this.prisma.leaveRequest.findMany({ where: { employeeId: { in: ids }, status: 'APPROVED', half: null, OR: [{ dates: { has: d } }, { dates: { isEmpty: true }, fromDate: { lte: d }, toDate: { gte: d } }] }, select: { employeeId: true, kind: true } }),
      this.prisma.holiday.findUnique({ where: { date: d } }),
    ]);
    const rec = new Map(records.map(r => [r.employeeId, r]));
    const lv = new Map<string, string>(); for (const l of leaves) if (!lv.has(l.employeeId) || l.kind !== 'WFH') lv.set(l.employeeId, l.kind);
    const c = { total: emps.length, present: 0, absent: 0, onLeave: 0, halfDay: 0, late: 0, wfh: 0, holiday: 0, weeklyOff: 0, notYet: 0, noRecord: 0, lop: 0 };
    const hm = (t: string) => +t.slice(0, 2) * 60 + +t.slice(3);
    for (const e of emps) {
      const r = rec.get(e.id), leave = lv.get(e.id);
      const presentStatus = r && (r.checkIn || ['PRESENT', 'LATE', 'HALF_DAY', 'WORKING', 'WFH'].includes(r.status));
      if (presentStatus) {
        c.present++;
        if (r!.status === 'HALF_DAY') c.halfDay++;
        if (r!.status === 'LATE') c.late++;
        if (r!.wfh || r!.status === 'WFH') c.wfh++;
      } else if (r?.status === 'LEAVE' || (leave && leave !== 'WFH')) c.onLeave++;
      else if (r?.status === 'ABSENT') c.absent++;
      else if (holiday || r?.status === 'HOLIDAY') c.holiday++;
      else if ((e.shift?.weeklyOffDays ?? [0]).includes(new Date(date + 'T00:00:00Z').getUTCDay())) c.weeklyOff++;
      else if (date > todayL.date || (date === todayL.date && todayL.minutes < hm(e.shift?.endTime || '18:30') + 60)) c.notYet++;
      else if (leave === 'WFH') c.wfh++;
      else if (date < '2026-12-16') c.noRecord++; // attendance starts on 16 Dec 2026
      else c.absent++;
      if (r?.status === 'ABSENT' && r.leaveDeduct === 'LOP') c.lop++;
    }
    return { date, ...c };
  }

  @Get('calendar/:employeeId')
  async calendar(@User() u: Principal, @Param('employeeId') id: string, @Query('month') month: string) {
    if (!(await this.prisma.employee.findFirst({ where: { id, ...employeeScope(u) } }))) throw new NotFoundException();
    return calendarFor(this.prisma, id, month, this.svc);
  }

  /** Streams a private selfie; only for admins within scope. Token may be passed as ?token= for <img>. */
  @Get('photo/:photoId')
  async photo(@User() u: Principal, @Param('photoId') id: string, @Res() res: Response) {
    const p = await this.prisma.attendancePhoto.findUnique({ where: { id }, include: { event: { include: { employee: true } } } });
    if (!p || p.deleted) throw new NotFoundException();
    if (u.kind === 'admin' && u.officeIds && !u.officeIds.includes(p.event.employee.officeId || '')) throw new ForbiddenException();
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.sendFile(path.join(UPLOAD_DIR, p.path));
  }

  private async scoped(u: Principal, employeeId: string) {
    if (!(await this.prisma.employee.findFirst({ where: { id: employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
  }
  /** Every admin correction needs a reason; it is kept in the audit log. */
  private static reason(v: any) {
    const s = typeof v === 'string' ? v.trim().slice(0, 300) : '';
    if (s.length < 3) throw new BadRequestException('Write the reason for this change');
    return s;
  }
  /** How days look now, to keep the original and the changed values in the audit log. */
  private async look(employeeId: string, dates: string[]) {
    const rows = await this.prisma.attendanceRecord.findMany({ where: { employeeId, date: { in: dates.map(dateOnly) } }, select: { date: true, status: true, checkIn: true, checkOut: true, workMinutes: true } });
    return Object.fromEntries(rows.map(r => [r.date.toISOString().slice(0, 10), { status: r.status, checkIn: r.checkIn, checkOut: r.checkOut, workMinutes: r.workMinutes }]));
  }

  /** Runs a correction and logs who, why, and the values before and after. */
  private async corrected<T>(u: Principal, action: string, employeeId: string, dates: string[], meta: any, run: () => Promise<T>) {
    const before = await this.look(employeeId, dates), r = await run();
    await audit(this.prisma, u, action, employeeId, { ...meta, dates, before, after: await this.look(employeeId, dates) });
    return r;
  }
  private static STATUSES = ['PRESENT', 'HALF_DAY', 'ABSENT', 'WFH', 'LEAVE'];
  private static okDate = (d: any) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

  /** One day for the hourly view: events, admin-marked worked time, live numbers, shift. */
  @Get('day/:employeeId')
  async day(@User() u: Principal, @Param('employeeId') id: string, @Query('date') date: string) {
    await this.scoped(u, id);
    if (!AttendanceController.okDate(date)) throw new BadRequestException('Invalid date');
    const e = await this.prisma.employee.findUniqueOrThrow({ where: { id }, include: { shift: true, office: true } });
    const record = await this.prisma.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: id, date: dateOnly(date) } }, include: { events: { orderBy: { at: 'asc' }, select: { id: true, type: true, at: true, source: true, method: true, verify: true, confidence: true, confirmedAt: true } }, adjustments: { orderBy: { fromAt: 'asc' } } } });
    // When the phone reached / left the office area that day (before check-in), shown as a placeholder.
    const presence = await this.prisma.presence.findUnique({ where: { employeeId_date: { employeeId: id, date: dateOnly(date) } }, select: { stage: true, arrivedAt: true, leftAt: true } });
    const tz = e.office?.timezone || 'Asia/Kolkata', { rules } = await loadRules(this.prisma, id);
    const visits = await this.prisma.clientVisit.findMany({ where: { employeeId: id, date: dateOnly(date), status: { in: ['APPROVED', 'PENDING'] } }, orderBy: { fromAt: 'asc' }, select: { id: true, fromAt: true, toAt: true, client: true, status: true } });
    const parts = record?.checkIn ? this.svc.partsOf(record, visits.filter(v => v.status === 'APPROVED'), e.shift, tz, rules.minWorkMinutes) : !record || record.status === 'WORKING' ? await this.svc.notHereYet(id, date) : [];
    return { date, now: await this.svc.whereNow(record, e.shift, tz), parts, visits, record, presence, day: record ? await this.svc.dayNumbers(record) : null, sessions: record ? await this.svc.sessions(record, e.shift, e.office?.timezone || 'Asia/Kolkata') : [], shift: e.shift, timezone: e.office?.timezone || 'Asia/Kolkata' };
  }

  /** Every employee's late time in a month ("YYYY-MM"). */
  @Get('late-month')
  lateMonth(@User() u: Principal, @Query('month') month: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) throw new BadRequestException('Choose the month');
    return lateMonthFor(this.prisma, employeeScope(u), month);
  }

  /** Past days marked Late whose hours reached a full day (preview; nothing is changed). */
  @Get('late-covered')
  lateCovered(@User() u: Principal) { return this.svc.lateCovered(employeeScope(u)); }

  /** Marks the chosen ones of those days Present. */
  @Post('late-covered')
  async applyLateCovered(@User() u: Principal, @Body() b: { ids: string[] }) {
    if (!Array.isArray(b.ids) || !b.ids.length || !b.ids.every(x => typeof x === 'string')) throw new BadRequestException('Choose the days');
    const days = await this.svc.applyLateCovered(employeeScope(u), b.ids);
    await audit(this.prisma, u, 'attendance.late_covered', undefined, { days: days.map(d => ({ id: d.id, date: d.date, employeeCode: d.employeeCode })) });
    return { updated: days.length };
  }

  /** Set the status of one or more days (fullDay: PRESENT also counts the shift hours as worked). */
  @Post('adjust')
  async adjust(@User() u: Principal, @Body() b: { employeeId: string; dates: string[]; status: string; fullDay?: boolean; note?: string }) {
    await this.scoped(u, b.employeeId);
    if (!Array.isArray(b.dates) || !b.dates.length || b.dates.length > 62 || !b.dates.every(AttendanceController.okDate)) throw new BadRequestException('Choose the days');
    if (!AttendanceController.STATUSES.includes(b.status)) throw new BadRequestException('Unknown status');
    const note = AttendanceController.reason(b.note);
    return this.corrected(u, 'attendance.adjust', b.employeeId, b.dates, { status: b.status, fullDay: !!b.fullDay, note }, () => this.svc.adjustDays(u.id, b.employeeId, b.dates, b.status as any, { fullDay: !!b.fullDay, note }));
  }

  /** Mark hours of a day as worked, e.g. ranges [{ from: '14:00', to: '15:00' }]. */
  @Post('adjust/hours')
  async adjustHours(@User() u: Principal, @Body() b: { employeeId: string; date: string; ranges: { from: string; to: string }[]; note?: string }) {
    await this.scoped(u, b.employeeId);
    if (!AttendanceController.okDate(b.date) || !Array.isArray(b.ranges)) throw new BadRequestException('Choose the hours');
    const note = AttendanceController.reason(b.note), ranges = b.ranges.slice(0, 48);
    return this.corrected(u, 'attendance.adjust_hours', b.employeeId, [b.date], { ranges, note }, () => this.svc.addWorkedTime(u.id, b.employeeId, b.date, ranges, note));
  }

  @Delete('adjust/hours/:id')
  async removeHours(@User() u: Principal, @Param('id') id: string) {
    const a = await this.prisma.attendanceAdjustment.findUnique({ where: { id }, include: { record: { select: { date: true } } } });
    if (!a) throw new NotFoundException();
    await this.scoped(u, a.employeeId);
    return this.corrected(u, 'attendance.adjust_remove', a.employeeId, [a.record.date.toISOString().slice(0, 10)], { id, note: 'Marked hours removed' }, () => this.svc.removeWorkedTime(id));
  }

  /** Undo all admin changes of a day. */
  @Post('adjust/reset')
  async reset(@User() u: Principal, @Body() b: { employeeId: string; date: string }) {
    await this.scoped(u, b.employeeId);
    if (!AttendanceController.okDate(b.date)) throw new BadRequestException('Invalid date');
    return this.corrected(u, 'attendance.adjust_reset', b.employeeId, [b.date], { note: 'Changes undone' }, () => this.svc.resetDay(b.employeeId, b.date));
  }

  /** Running additional hours of an employee's record: start and the last time the phone was seen in the office. */
  @Get('extra/:recordId')
  async extra(@User() u: Principal, @Param('recordId') id: string) {
    const r = await this.prisma.attendanceRecord.findFirst({ where: { id, employee: employeeScope(u) } });
    if (!r) throw new NotFoundException();
    const x = await this.svc.openExtra(id);
    return x ? { start: x.start, lastInside: x.lastInside, leftAt: x.leftAt } : null;
  }

  /** Admin stops running additional hours: counted up to `at` (default: last seen in the office), or not at all. */
  @Post('extra/:recordId/stop')
  async stopExtra(@User() u: Principal, @Param('recordId') id: string, @Body() b: { at?: string; count?: boolean }) {
    const r = await this.prisma.attendanceRecord.findFirst({ where: { id, employee: employeeScope(u) } });
    if (!r) throw new NotFoundException();
    const x = await this.svc.openExtra(id);
    if (!x) throw new BadRequestException('Additional hours are not running');
    let at = b.count === false ? x.start : b.at ? new Date(b.at) : x.lastInside;
    if (isNaN(+at)) throw new BadRequestException('Invalid time');
    if (+at > Date.now()) at = new Date();
    const res = await this.svc.closeExtra(id, at, b.count === false ? 'admin_not_counted' : 'admin');
    await audit(this.prisma, u, 'attendance.extra_stop', r.employeeId, { recordId: id, at: res.at, count: b.count !== false });
    return res.rec;
  }

  /** Manual check-in/out by an admin (fallback). */
  @Post('manual')
  async manual(@User() u: Principal, @Body() b: { employeeId: string; type: EventType; at?: string; note?: string }) {
    const note = AttendanceController.reason(b.note), at = b.at ? new Date(b.at) : new Date();
    if (isNaN(+at) || +at > Date.now() + 60e3) throw new BadRequestException('Invalid time');
    if (!(await this.prisma.employee.findFirst({ where: { id: b.employeeId, ...employeeScope(u) } }))) throw new NotFoundException();
    return this.corrected(u, 'attendance.manual', b.employeeId, [localParts(at, 'Asia/Kolkata').date], { type: b.type, at, note }, () => this.svc.punch(b.employeeId, { type: b.type, source: 'manual', at: b.at ? at : undefined }));
  }
}
