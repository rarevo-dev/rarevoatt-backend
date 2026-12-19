// Run: npx ts-node test/ledger.spec.ts  (daily results, monthly totals, loss of pay, corrections, access)
import 'reflect-metadata';
import * as assert from 'assert';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AttendanceController, MyAttendanceController } from '../src/attendance/attendance.controller';
import { AttendanceService } from '../src/attendance/attendance.service';
import { DayInput, LedgerRecord, ledgerDay, ledgerTotals } from '../src/attendance/ledger';
import { MonthService } from '../src/attendance/month.service';
import { afterShiftOf, resolveRules } from '../src/attendance/rules';
import { AuthGuard } from '../src/common/auth.guard';
import { workDay, zonedTime } from '../src/common/time';
import { ReportsController } from '../src/reports/reports.controller';

const TZ = 'Asia/Kolkata', iso = (d: Date) => d.toISOString().slice(0, 10), day = (s: string) => new Date(s + 'T00:00:00Z');
const shift = { name: 'General', startTime: '10:00', endTime: '18:00', graceMinutes: 10, breakMinutes: 60, breakPaid: true, maxExitMinutes: 30, maxExitsPerDay: null, exitDelayMinutes: 15, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540, weeklyOffDays: [0], verifyMethod: 'EITHER' };
// Extra hours without approval here, so the plain formulas are visible; approval is tested on its own below.
const free = resolveRules(shift, { overtimeApproval: false }, null).rules, approval = resolveRules(shift, { overtimeApprovalFrom: '2026-12-01' }, null).rules;

/** The real service on one employee's in-memory days; the clock stands at `now`. */
function world(o: { holidays?: string[]; leaves?: any[]; settings?: any; shift?: any } = {}) {
  const sh = { ...shift, ...o.shift }, office = { id: 'o', name: 'Office', timezone: TZ, geofence: { latitude: 17.4, longitude: 78.4, radiusM: 100 } };
  const emp: any = { id: 'e1', name: 'A', employeeCode: 'E1', active: true, officeId: 'o', office, shift: sh, attendanceRules: null, department: null };
  const recs: any[] = [], audits: any[] = [], adjustments: any[] = [], exceptions: any[] = [], settings: any = { shortDayLateFrom: '2026-12-01', overtimeApproval: false, ...o.settings };
  const byId = (id: string) => recs.find(r => r.id === id), inRange = (d: Date, w: any) => !w || (w instanceof Date ? +d === +w : (!w.gte || d >= w.gte) && (!w.lte || d <= w.lte) && (!w.in || w.in.some((x: Date) => +x === +d)));
  const leaveHit = (w: any) => (o.leaves || []).filter(l => l.status === 'APPROVED' && (w.half === undefined || (w.half === null ? !l.half : !!l.half)) && (!w.kind?.not || l.kind !== w.kind.not) && (!w.OR || l.dates.some((d: Date) => +d === +w.OR[0].dates.has)));
  const db: any = {
    employee: { findUnique: async () => emp, findUniqueOrThrow: async () => emp, findFirst: async () => emp, findMany: async (q: any) => [{ ...emp, records: recs.filter(r => inRange(r.date, q.include.records.where?.date)).sort((a, b) => +a.date - +b.date) }] },
    setting: { findMany: async () => Object.entries(settings).map(([key, value]) => ({ key, value })), findUnique: async ({ where }: any) => (where.key in settings ? { value: settings[where.key] } : null) },
    holiday: { findUnique: async ({ where }: any) => ((o.holidays || []).includes(iso(where.date)) ? { name: 'Holiday' } : null), findMany: async () => (o.holidays || []).map(d => ({ name: 'Holiday', date: day(d) })) },
    leaveRequest: { findFirst: async ({ where }: any) => leaveHit(where)[0] ?? null, findMany: async () => o.leaves || [] },
    timeCorrection: { findMany: async () => [] }, clientVisit: { findMany: async () => [], findFirst: async () => null }, officeWifi: { findMany: async () => [] }, notification: { count: async () => 0, findMany: async () => [] },
    attendanceException: { findMany: async () => exceptions, deleteMany: async () => ({}) }, auditLog: { create: async ({ data }: any) => audits.push({ createdAt: new Date(), admin: { name: 'Boss' }, ...data }), findMany: async () => audits },
    attendanceAdjustment: { findMany: async ({ where }: any) => adjustments.filter(a => a.recordId === where.recordId), create: async ({ data }: any) => adjustments.push(data) },
    presence: { findUnique: async () => null, upsert: async () => ({}), updateMany: async () => ({}) },
    attendanceEvent: { findUnique: async () => null, findFirst: async () => null, findMany: async ({ where }: any) => byId(where.recordId).events, create: async ({ data }: any) => (byId(data.recordId).events.push(data), data) },
    attendanceRecord: {
      findUnique: async ({ where }: any) => { const r = where.id ? byId(where.id) : recs.find(x => +x.date === +where.employeeId_date.date); return r ? { ...r, events: [...r.events] } : null; },
      findUniqueOrThrow: async ({ where }: any) => byId(where.id), findMany: async ({ where }: any) => recs.filter(r => inRange(r.date, where.date) && (!('needMinutes' in where) || r.needMinutes == null) && (!where.OR || r.shortHours || r.status === 'HALF_DAY')).map(r => ({ ...r, employee: emp })),
      update: async ({ where, data }: any) => Object.assign(byId(where.id), data), create: async ({ data }: any) => { const r = { id: 'r' + recs.length, events: [], workMinutes: 0, lateMinutes: 0, statusOverride: null, ...data }; recs.push(r); return r; },
      upsert: async ({ where, create, update }: any) => { const r = recs.find(x => +x.date === +where.employeeId_date.date); return r ? Object.assign(r, update) : db.attendanceRecord.create({ data: create }); },
    },
    $transaction: (x: any[]) => Promise.all(x),
  };
  const leave: any = { setting: async (k: string, d: any) => settings[k] ?? d, report: async () => [{ employeeId: 'e1', used: 1, extraPaid: 0, lop: 0, closing: 0.17, remainingYear: 0.17 }], absenceDeduct: async () => 'LOP' };
  const notify: any = { emitAdmins() {}, toEmployee: async () => {}, toAdmins: async () => {} };
  const svc = new AttendanceService(db, notify, leave), months = new MonthService(db, leave);
  const at = async <T>(now: Date, f: () => Promise<T>) => { const R = Date; (global as any).Date = class extends R { constructor(...a: any[]) { a.length ? super(...(a as [any])) : super(+now); } static now() { return +now; } }; try { return await f(); } finally { (global as any).Date = R; } };
  const when = (date: string, hm: string) => zonedTime(date, +hm.slice(0, 2) * 60 + +hm.slice(3), TZ);
  /** Works a day: check-in, optional check-out, then midnight passes. */
  const work = async (date: string, from: string, to: string | null, next = 0) => {
    const a = when(date, from); await at(a, () => svc.punch('e1', { type: 'CHECK_IN', source: 'manual', at: a } as any));
    if (to) { const b = new Date(+when(date, to) + next * 864e5); await at(b, () => svc.punch('e1', { type: 'CHECK_OUT', source: 'manual', at: b } as any)); await at(new Date(+b + 864e5), () => svc.settleShortDays(new Date(+b + 864e5))); }
  };
  const report = async (month: string, now = '2027-06-01') => (await months.report({}, month, day(now)))[0];
  const on = async (date: string, now?: string) => { const d = (await report(date.slice(0, 7), now)).days.find(x => x.date === date)!; return d; };
  return { leaves: o.leaves!, recs, audits, adjustments, exceptions, settings, db, svc, months, work, report, on, at, when, emp };
}
const nums = (d: any) => [d.worked, d.remaining, d.extra, d.balance];
const pure = (x: Omit<Partial<DayInput>, 'rec'> & { rec?: any }) => ledgerDay({ date: '2026-12-21', today: '2026-12-31', startedOn: '2026-12-16', kind: 'WORKDAY', rules: free, lopFromShortage: true, ...x, rec: x.rec ? ({ id: 'r', date: day('2026-12-21'), checkIn: new Date(), checkOut: new Date(), workMinutes: 480, lateMinutes: 0, status: 'PRESENT', ...x.rec } as LedgerRecord) : null });

(async () => {
  // Cases A-D of the spec, through the real check-in / check-out.
  let w = world();
  await w.work('2026-12-21', '10:00', '18:00'); assert.deepEqual(nums(await w.on('2026-12-21')), [480, 0, 0, 0]);
  await w.work('2026-12-22', '11:00', '18:00'); let d = await w.on('2026-12-22'); assert.deepEqual(nums(d), [420, 60, 0, -60]); assert.deepEqual([d.status, d.late, d.lop], ['LATE', 60, 60]);
  await w.work('2026-12-23', '11:00', '19:00'); d = await w.on('2026-12-23'); assert.deepEqual(nums(d), [480, 0, 0, 0]); assert.deepEqual([d.status, d.late, d.lop], ['PRESENT', 60, 0]); // late at arrival, made up
  await w.work('2026-12-24', '10:00', '19:00'); assert.deepEqual(nums(await w.on('2026-12-24')), [540, 0, 60, 60]);
  // One day never changes another: Tuesday's shortage and Thursday's extra both stay.
  assert.deepEqual(nums(await w.on('2026-12-22')), [420, 60, 0, -60]);
  // Early check-out, on time in the morning: not late at arrival, but an hour is missing.
  await w.work('2026-12-25', '10:00', '17:00'); d = await w.on('2026-12-25'); assert.deepEqual([d.late, d.remaining, d.lop], [0, 60, 60]);
  // A few minutes within the allowance are shown but excused. Less than half the hours = half day.
  await w.work('2026-12-28', '10:05', '18:00'); d = await w.on('2026-12-28'); assert.deepEqual([d.status, d.remaining, d.lop], ['PRESENT', 5, 0]);
  await w.work('2026-12-29', '10:00', '13:00'); d = await w.on('2026-12-29'); assert.deepEqual([d.status, d.remaining, d.lop], ['HALF_DAY', 300, 300]);

  // Month totals are exactly the sums of the days.
  let m = await w.report('2026-12');
  const sum = (k: string) => m.days.reduce((t: number, x: any) => t + (x.state === 'DONE' ? x[k] : 0), 0);
  for (const k of ['scheduled', 'worked', 'remaining', 'extra', 'balance', 'lop', 'late'] as const) assert.equal(m.totals[k], sum(k), k);
  assert.equal(m.totals.worked, m.totals.scheduled - m.totals.remaining + m.totals.extra); // reconciles
  assert.equal(m.totals.balance, m.totals.extra - m.totals.remaining);
  assert.deepEqual([m.totals.present, m.totals.halfDays, m.totals.lateDays], [7, 1, 2]); // LATE = 22 and 25 Dec
  assert.deepEqual(m.leave, { taken: 1, leftMonth: 0.17, leftYear: 0.17 }); // from the leave calculation, not typed in
  // Absent days are classified, not counted as 8 scheduled hours. Days before attendance started are empty.
  const off = (x: string) => m.days.find((q: any) => q.date === x)!;
  assert.deepEqual([off('2026-12-30').status, off('2026-12-30').scheduled, off('2026-12-30').lop, off('2026-12-30').lopDays], ['ABSENT', 0, 480, 1]);
  assert.equal(off('2026-12-15').state, 'NONE'); assert.equal(off('2026-12-20').status, 'OFF');

  // Added on 23 December: not absent on the days before.
  const late = world(); late.emp.joinedAt = day('2026-12-23'); const lm = await late.report('2026-12'); assert.deepEqual([lm.days[21].state, lm.days[22].status, lm.totals.absent], ['NONE', 'ABSENT', 8]);
  // Joined on the 21st: the first report covers the 21st to the 31st, the next month is a whole one like everyone else's.
  const nj = world(); nj.emp.joinedAt = day('2027-03-21'); await nj.work('2027-03-22', '11:00', '18:00'); await nj.work('2027-03-23', '10:00', '19:00'); // 22 March 2027 is a Monday
  let nr = await nj.report('2027-03'); assert.deepEqual([nr.from, nr.joinedInMonth, nr.days.filter((x: any) => x.state === 'DONE')[0].date], ['2027-03-21', true, '2027-03-21']);
  assert.deepEqual([nr.totals.present, nr.totals.absent, nr.totals.late, nr.totals.extra, nr.totals.remaining, nr.totals.lop], [2, 7, 60, 60, 60, 60 + 7 * 480]);
  // In the shift and after it, separately; both add up to the worked hours.
  assert.deepEqual([nr.totals.worked, nr.totals.inShift, nr.totals.afterShift], [960, 900, 60]);
  nr = await nj.report('2027-04'); assert.deepEqual([nr.from, nr.joinedInMonth, nr.totals.absent], [null, false, 26]); assert.equal((await nj.report('2027-02')).totals.absent, 0);
  const at2 = (h: string) => zonedTime('2027-03-22', +h.slice(0, 2) * 60 + +h.slice(3), TZ), E = (type: string, h: string, source = 'app') => ({ type, at: at2(h), source }), R = (a: string, b: string, w: number, x = {}) => ({ checkIn: at2(a), checkOut: at2(b), workMinutes: w, ...x });
  const after = (r: any, ev: any[] = [], man: any[] = [], now?: Date) => afterShiftOf(r, ev, [], man, free, at2('18:00'), now);
  assert.equal(after(R('10:00', '18:00', 480)), 0); assert.equal(after(R('09:30', '20:00', 630)), 120); // early arrival belongs to the shift
  assert.equal(after(R('10:00', '20:00', 480), [E('BREAK_START', '13:00', 'geofence'), E('BREAK_END', '15:00', 'geofence')]), 120); // away 2 h in the shift
  assert.equal(after(R('10:00', '18:00', 570), [E('EXTRA_IN', '19:00'), E('EXTRA_OUT', '20:30')]), 90); // came back after the shift
  assert.equal(after(R('10:00', '14:00', 420), [E('EXTRA_IN', '16:00'), E('EXTRA_OUT', '19:00')]), 60); // old additional hours over the shift end
  assert.equal(after(R('10:00', '13:00', 300, { needMinutes: 0 })), 300); // weekly off: no shift
  assert.equal(after(R('10:00', '17:00', 540), [], [{ fromAt: at2('17:00'), toAt: at2('19:00') }]), 60); // marked as worked by an admin
  assert.equal(after({ checkIn: at2('10:00'), checkOut: null, workMinutes: 570 }, [], [], at2('19:30')), 90); // still working
  // Week, month and year of a profile: the same days, and the months of a year add up to the year.
  const per = (p: string, d: string): Promise<any> => nj.months.period({}, p, d, day('2027-06-01'));
  const wk = await per('week', '2027-03-24'), mo = await per('month', '2027-03-05'), yr = await per('year', '2027-07-01'), mar = (await nj.report('2027-03')).totals;
  assert.deepEqual([wk.start, wk.end, wk.days.length, wk.joined, wk.totals.late, wk.totals.extra], ['2027-03-22', '2027-03-28', 7, null, 60, 60]);
  assert.deepEqual(wk.days[1].sessions!.map((x: any) => [x.type, x.minutes]), [['NORMAL', 480], ['ADDITIONAL', 60]]); assert.equal(yr.days[81].sessions, undefined);
  assert.deepEqual(mo.totals, mar); assert.equal(mo.joined, '2027-03-21'); assert.deepEqual([yr.days.length, yr.months.length], [365, 12]); assert.deepEqual(yr.months[2].totals, mar);
  for (const k of ['late', 'lop', 'worked', 'extra', 'absent']) assert.equal(yr.months.reduce((t: number, x: any) => t + x.totals[k], 0), yr.totals[k]);
  assert.deepEqual([(await per('week', '2027-01-01')).start, (await per('week', '2027-01-03')).end], ['2026-12-28', '2027-01-03']);
  await assert.rejects(per('day', '2027-03-01')); await assert.rejects(per('week', 'x'));

  // A later shift change does not alter finished days.
  w.emp.shift.minWorkMinutes = 540; assert.deepEqual(nums(await w.on('2026-12-21')), [480, 0, 0, 0]); w.emp.shift.minWorkMinutes = 480;

  // Weekly off and holiday: nothing is required, whatever is worked is extra, coming late does not exist.
  w = world({ holidays: ['2026-12-25'] });
  await w.work('2026-12-27', '12:00', '15:00'); d = await w.on('2026-12-27'); assert.deepEqual([d.status, d.scheduled, d.remaining, d.extra, d.late, d.lop], ['PRESENT', 0, 0, 180, 0, 0]);
  await w.work('2026-12-25', '10:00', '12:00'); d = await w.on('2026-12-25'); assert.deepEqual([d.scheduled, d.extra, d.lop], [0, 120, 0]);
  // Old records get the same treatment when the server starts; a second start changes nothing.
  w.recs.push({ id: 'old', employeeId: 'e1', date: day('2026-12-20'), status: 'HALF_DAY', statusOverride: null, checkIn: w.when('2026-12-20', '11:00'), checkOut: w.when('2026-12-20', '13:00'), workMinutes: 120, lateMinutes: 60, needMinutes: null, events: [] });
  assert.equal(await w.svc.snapshotDays(), 1); d = await w.on('2026-12-20'); assert.deepEqual([d.status, d.scheduled, d.remaining, d.extra, d.late], ['PRESENT', 0, 0, 120, 0]); assert.equal(await w.svc.snapshotDays(), 0);

  // Breaks: paid within the allowance; unpaid break is cut from the hours.
  const withBreak = async (breakPaid: boolean) => { const x = world({ shift: { breakPaid } }); await x.work('2026-12-21', '10:00', null); const r = x.recs[0]; r.events.push({ type: 'BREAK_START', at: x.when('2026-12-21', '13:00'), source: 'app' }, { type: 'BREAK_END', at: x.when('2026-12-21', '13:45'), source: 'app' }); const out = x.when('2026-12-21', '18:00'); await x.at(out, () => x.svc.punch('e1', { type: 'CHECK_OUT', source: 'manual', at: out } as any)); return x.on('2026-12-21'); };
  assert.equal((await withBreak(true)).worked, 480); assert.equal((await withBreak(false)).worked, 435);

  // Missing check-out: shown as incomplete, in no total. Unknown leaving time (phone off): the same until checked.
  w = world({ settings: { attendanceStart: '2026-12-21' } }); await w.work('2026-12-21', '10:00', null);
  m = await w.report('2026-12', '2026-12-22'); assert.deepEqual([off('2026-12-21').state, m.totals.incomplete, m.totals.worked, m.totals.lop], ['INCOMPLETE', 1, 0, 0]);
  await w.work('2026-12-22', '10:00', '15:00'); w.exceptions.push({ employeeId: 'e1', date: day('2026-12-22') });
  m = await w.report('2026-12', '2026-12-23'); assert.deepEqual([off('2026-12-22').state, m.totals.incomplete, m.totals.scheduled], ['INCOMPLETE', 2, 0]);
  w.exceptions.pop(); m = await w.report('2026-12', '2026-12-23'); assert.deepEqual([off('2026-12-22').state, m.totals.scheduled, m.totals.remaining], ['DONE', 480, 180]);
  // Duplicate check-in, and a check-out before the check-in, are refused.
  await assert.rejects(w.work('2026-12-22', '11:00', null), /Already checked in/);
  await assert.rejects(w.at(w.when('2026-12-21', '12:00'), () => w.svc.punch('e1', { type: 'CHECK_OUT', source: 'manual', at: w.when('2026-12-21', '09:00') } as any)), /after the check-in/);

  // Leave: approved, loss of pay, half day, half day unpaid, work from home. Nothing is counted twice.
  const L = (date: string, x: any = {}) => ({ employeeId: 'e1', status: 'APPROVED', kind: 'LEAVE', half: null, dates: [day(date)], fromDate: day(date), toDate: day(date), lopDates: x.lop ? [day(date)] : [], leaveType: { name: 'Casual' }, ...x });
  w = world({ leaves: [L('2026-12-21'), L('2026-12-22', { lop: true }), L('2026-12-23', { half: 'FIRST' }), L('2026-12-24', { half: 'SECOND', lop: true }), L('2026-12-28', { kind: 'WFH' }), L('2026-12-20')] });
  await w.work('2026-12-23', '14:00', '18:00'); await w.work('2026-12-24', '10:00', '14:00');
  m = await w.report('2026-12');
  const got = (x: string) => { const q = off(x); return [q.status, q.scheduled, q.remaining, q.lop, q.lopDays]; };
  assert.deepEqual(got('2026-12-21'), ['LEAVE', 0, 0, 0, 0]); assert.deepEqual(got('2026-12-22'), ['LEAVE', 0, 0, 480, 1]);
  assert.deepEqual(got('2026-12-23'), ['PRESENT', 240, 0, 0, 0]); assert.deepEqual(got('2026-12-24'), ['PRESENT', 240, 0, 240, 0.5]);
  assert.equal(off('2026-12-28').status, 'WFH'); assert.equal(off('2026-12-20').status, 'OFF'); // leave on a weekly off is no leave day
  assert.equal(m.totals.leaveDays, 3);
  // Came to work on a full leave day: all day = Present, leave given back; half the day = half day, half given back;
  // an hour only = the leave stays. Nothing is missing on such a day. Cancelled later = a normal day again.
  const came = async (to: string, x: any = {}) => { const v = world({ leaves: [L('2026-12-21', x)] }); await v.work('2026-12-21', '11:00', to); const q = await v.on('2026-12-21'); return [q.status, v.recs[0].leaveUsed, q.late, q.remaining, q.lop, q.leaveDays]; };
  assert.deepEqual(await came('19:00'), ['PRESENT', 0, 0, 0, 0, 0]);
  assert.deepEqual(await came('16:00'), ['HALF_DAY', 0.5, 0, 0, 0, 0.5]);
  assert.deepEqual(await came('12:00'), ['LEAVE', 1, 0, 0, 0, 1]);
  assert.deepEqual(await came('16:00', { lop: true }), ['HALF_DAY', 0.5, 0, 0, 240, 0.5]); // unpaid leave: half of it stays unpaid
  const back = world({ leaves: [L('2026-12-21')] }); await back.work('2026-12-21', '11:00', '16:00'); back.leaves.length = 0; await back.at(day('2026-12-23'), () => back.svc.applyLeave('e1', day('2026-12-21')));
  assert.deepEqual([(await back.on('2026-12-21')).status, back.recs[0].leaveUsed, (await back.on('2026-12-21')).remaining], ['LATE', null, 180]);
  // Leave for some hours: 10:00-12:00 off = 6 h needed and 12:00 is on time; 14:00-16:00 off in the middle = 6 h needed too.
  const hours = (from: string, to: string) => L('2026-12-21', { half: 'HOURS', leaveFrom: from, leaveTo: to, weight: 0.25 });
  w = world({ leaves: [hours('10:00', '12:00')] }); await w.work('2026-12-21', '12:00', '18:00'); d = await w.on('2026-12-21'); assert.deepEqual([d.status, d.scheduled, d.late, d.remaining, d.leaveDays], ['PRESENT', 360, 0, 0, 0.25]);
  w = world({ leaves: [hours('14:00', '16:00')] }); await w.work('2026-12-21', '11:00', '18:00'); d = await w.on('2026-12-21'); assert.deepEqual([d.scheduled, d.late, d.extra], [360, 60, 60]);

  // Absent: a used leave is not loss of pay as well.
  assert.deepEqual([pure({ rec: { status: 'ABSENT', checkIn: null, checkOut: null, workMinutes: 0, leaveDeduct: 'LEAVE' } }).lop, pure({ rec: { status: 'ABSENT', checkIn: null, checkOut: null, workMinutes: 0, leaveDeduct: 'LOP' } }).lop], [0, 480]);
  // Policy off: shortage is shown, but is not loss of pay. A day an admin set to Present is excused.
  assert.deepEqual([pure({ rec: { status: 'LATE', workMinutes: 420 } }).lop, pure({ rec: { status: 'LATE', workMinutes: 420 }, lopFromShortage: false }).lop, pure({ rec: { status: 'PRESENT', statusOverride: 'PRESENT', workMinutes: 420 } }).lop], [60, 0, 0]);

  // Extra hours with approval: waiting time is in no balance; approved counts; rejected does not.
  const ot = (x: any) => { const q = pure({ rules: approval, rec: { workMinutes: 540, ...x } }); return [q.extra, q.extraPending, q.balance, q.approval]; };
  assert.deepEqual(ot({}), [0, 60, 0, 'PENDING']); assert.deepEqual(ot({ overtimeStatus: 'APPROVED', overtimeDecidedMin: 60 }), [60, 0, 60, 'APPROVED']); assert.deepEqual(ot({ overtimeStatus: 'REJECTED', overtimeDecidedMin: 60 }), [0, 0, 0, 'REJECTED']);

  // Night shift over the month end belongs to the day it started. February in a leap year has 29 days.
  w = world({ shift: { startTime: '22:00', endTime: '06:00' } });
  await w.work('2026-12-31', '22:00', '06:00', 1); assert.deepEqual(nums(await w.on('2026-12-31')), [480, 0, 0, 0]); assert.equal((await w.report('2027-01')).totals.worked, 0);
  assert.equal((await world().report('2028-02')).days.length, 29); assert.equal((await world().report('2027-02')).days.length, 28);
  // Clock change (New York, 8 March 2026): 10:00-18:00 is still found at the right instants, 8 hours apart.
  const ny = (h: number) => zonedTime('2026-03-09', h * 60, 'America/New_York'); assert.equal((+ny(18) - +ny(10)) / 60e3, 480); assert.equal(workDay(ny(10), 'America/New_York').minutes, 600);
  assert.equal((+zonedTime('2026-03-08', 600, 'America/New_York') - +zonedTime('2026-03-07', 600, 'America/New_York')) / 36e5, 23);

  // Minutes are added, not rounded hours: 3 x 100 min = 300 min.
  assert.equal(ledgerTotals([1, 2, 3].map(() => pure({ rec: { workMinutes: 580 } }))).extra, 300);

  // Corrections need a reason and keep who, why, and the values before and after; the breakdown shows them.
  w = world(); await w.work('2026-12-21', '10:00', '14:30');
  const boss: any = { kind: 'admin', id: 'a1', role: 'SUPER_ADMIN', officeIds: null }, ctl = new AttendanceController(w.svc, w.db);
  await assert.rejects(ctl.adjustHours(boss, { employeeId: 'e1', date: '2026-12-21', ranges: [{ from: '14:30', to: '18:00' }], note: ' ' }), /reason/);
  assert.equal(w.audits.length, 0);
  await w.at(day('2026-12-23'), () => ctl.adjustHours(boss, { employeeId: 'e1', date: '2026-12-21', ranges: [{ from: '14:30', to: '18:00' }], note: 'Phone was off' }));
  const reports = new ReportsController(w.db, w.svc, w.months), detail = await reports.monthDays(boss, 'e1', '2026-12'), fixed = detail.days.find((x: any) => x.date === '2026-12-21')!;
  assert.deepEqual([fixed.worked, fixed.remaining, fixed.lop], [480, 0, 0]);
  const h = fixed.history[0]; assert.deepEqual([h.by, h.reason, h.before.workMinutes, h.after.workMinutes], ['Boss', 'Phone was off', 270, 480]);
  await assert.rejects(reports.month(boss, { month: '2026-13' }), /Choose the month/);

  // Access: an employee's token opens no admin report, and "my month" always asks for the own id.
  const guard = (user: any) => new AuthGuard({ verifyAsync: async () => user } as any, new Reflector(), { employee: { findUnique: async () => ({ id: 'e1', active: true, credential: { tokenVersion: 1, mustChangePassword: false } }) } } as any);
  const ctx = (cls: any, fn: any, token = 'x') => ({ getHandler: () => fn, getClass: () => cls, switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: token && `Bearer ${token}` }, url: '/api', method: 'GET' }) }) }) as any;
  const me = guard({ kind: 'employee', sub: 'e1', tv: 1 });
  for (const f of ['month', 'monthDays', 'monthExport', 'records', 'export'] as const) await assert.rejects(me.canActivate(ctx(ReportsController, ReportsController.prototype[f])), ForbiddenException);
  await assert.rejects(me.canActivate(ctx(AttendanceController, AttendanceController.prototype.adjust)), ForbiddenException);
  await assert.rejects(me.canActivate(ctx(MyAttendanceController, MyAttendanceController.prototype.month, '')), UnauthorizedException);
  assert.equal(await me.canActivate(ctx(MyAttendanceController, MyAttendanceController.prototype.month)), true);
  let asked: any; await new MyAttendanceController(null as any, null as any, null as any, { report: async (q: any) => ((asked = q), []) } as any).month({ kind: 'employee', id: 'e1' }, '2026-12'); assert.deepEqual(asked, { id: 'e1' });
  console.log('ledger: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
