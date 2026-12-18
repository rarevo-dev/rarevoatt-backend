// Run: npx ts-node test/late-cover.spec.ts
import 'reflect-metadata';
import * as assert from 'assert';
import { AttendanceService } from '../src/attendance/attendance.service';
import { hoursFor, lateMonthFor } from '../src/attendance/attendance.controller';
import { computeDay, lateBalance, resolveRules } from '../src/attendance/rules';
import { hideSettledLate } from '../src/common/late.interceptor';

const t = (hm: string, day = 16) => new Date(`2026-12-${day}T${hm}:00+05:30`);
const shift = { startTime: '10:00', endTime: '18:00', breakMinutes: 60, breakPaid: true, maxExitMinutes: 30, maxExitsPerDay: null, exitDelayMinutes: 15, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540 };
const extra = (a: string, b?: string) => [{ type: 'EXTRA_IN', at: t(a) }, ...(b ? [{ type: 'EXTRA_OUT', at: t(b) }] : [])];

/** The real service on a small in-memory record. */
function setup(rec: any, settings: Record<string, any> = {}, other: any = {}) {
  const r = { id: 'r1', employeeId: 'e1', date: new Date('2026-12-16T00:00:00Z'), status: 'WORKING', statusOverride: null, leaveDeduct: null, events: [], ...rec };
  const rows = Object.entries(settings).map(([key, value]) => ({ key, value }));
  const desc = () => ({ ...r, events: r.events.filter((e: any) => e.type.startsWith('EXTRA')).sort((a: any, b: any) => +b.at - +a.at).slice(0, 1), employee: { name: 'A', employeeCode: 'E1', office: null } });
  const prisma: any = {
    employee: { findUnique: async () => ({ attendanceRules: null, shift }) },
    setting: { findMany: async () => rows },
    attendanceAdjustment: { findMany: async () => [] }, clientVisit: { findMany: async () => [] },
    presence: { findUnique: async () => ({ zoneInside: true, zoneAt: r.seen }) },
    attendanceEvent: { findMany: async () => r.events, create: async ({ data }: any) => { r.events.push(data); } },
    attendanceRecord: { findUnique: async () => desc(), findMany: async ({ where }: any) => (!where.status?.in || where.status.in.includes(r.status) ? [desc()] : []), findUniqueOrThrow: async () => r, update: async ({ data }: any) => Object.assign(r, data) },
    auditLog: { create: async ({ data }: any) => { r.audit = data; } },
    holiday: { findUnique: async () => null }, leaveRequest: { findFirst: async () => null }, ...other,
    $transaction: (x: any[]) => Promise.all(x),
  };
  const leave: any = { setting: async (k: string, d: any) => settings[k] ?? d };
  const notify: any = { emitAdmins() {}, toEmployee: async () => {}, toAdmins: async () => {} };
  return { r, svc: new AttendanceService(prisma, notify, leave) };
}

(async () => {
  const rules = resolveRules(shift, {}, null).rules;
  assert.equal(rules.lateCoverEvening, true); // on by default
  assert.equal(resolveRules(shift, { lateCoverEvening: false }, null).rules.lateCoverEvening, false);

  // 42 min late, left at the shift end: stays late, 42 min remaining.
  let { r, svc } = setup({ checkIn: t('10:42'), lateMinutes: 42 });
  await svc.finalize('r1', t('18:00'));
  assert.equal(r.status, 'LATE'); assert.equal(r.workMinutes, 438);
  assert.deepEqual(lateBalance(r, rules), { late: 42, madeUp: 0, remaining: 42 });

  // Stayed until 18:42 without checking out: full day, Present.
  ({ r, svc } = setup({ checkIn: t('10:42'), lateMinutes: 42 }));
  await svc.finalize('r1', t('18:42'));
  assert.equal(r.status, 'PRESENT'); assert.deepEqual(lateBalance(r, rules), { late: 0, madeUp: 0, remaining: 0 }); // not late any more

  // Stayed 20 min: still late, 22 min remaining.
  ({ r, svc } = setup({ checkIn: t('10:42'), lateMinutes: 42 }));
  await svc.finalize('r1', t('18:20'));
  assert.equal(r.status, 'LATE'); assert.deepEqual(lateBalance(r, rules), { late: 42, madeUp: 20, remaining: 22 });

  // Came back 19:00-20:00 as extra hours: 42 min fill the day, only 18 min are overtime.
  ({ r, svc } = setup({ checkIn: t('10:42'), lateMinutes: 42, events: extra('19:00', '20:00') }));
  await svc.finalize('r1', t('18:00'));
  assert.equal(r.status, 'PRESENT'); assert.equal(r.workMinutes, 498); assert.equal(r.overtimeMin, 18);
  // On time: all extra hours stay overtime, as before.
  assert.equal(computeDay(extra('19:00', '20:00'), t('10:00'), t('18:00'), [], rules).overtimeMin, 60);
  // Setting off: late stays late.
  ({ r, svc } = setup({ checkIn: t('10:42'), lateMinutes: 42 }, { lateCoverEvening: false }));
  await svc.finalize('r1', t('18:42'));
  assert.equal(r.status, 'LATE');
  // Left at noon: half day.
  ({ r, svc } = setup({ checkIn: t('10:42'), lateMinutes: 42 }));
  await svc.finalize('r1', t('12:00'));
  assert.equal(r.status, 'HALF_DAY'); assert.equal(lateBalance(r, rules).remaining, 42);

  // Extra hours running at 21:00: an on-time day ends at 20:00, a late day goes on until midnight at most.
  const run = () => ({ checkOut: t('18:00'), events: extra('19:00') });
  ({ r, svc } = setup({ ...run(), checkIn: t('10:00'), lateMinutes: 0, seen: t('21:00') }));
  assert.equal(await svc.endExtraHours(t('21:00')), 1); assert.equal(r.extraMinutes, 60);
  ({ r, svc } = setup({ ...run(), checkIn: t('15:00'), lateMinutes: 300, seen: t('21:00') }));
  assert.equal(await svc.endExtraHours(t('21:00')), 0);
  r.seen = t('00:02', 17);
  assert.equal(await svc.endExtraHours(t('00:04', 17)), 1);
  assert.equal(r.extraMinutes, 300); assert.equal(r.workMinutes, 480); assert.equal(r.status, 'PRESENT');

  // Past days: only those with full hours are listed; applying changes the status and overtime, not the hours.
  const past = { status: 'LATE', checkIn: t('10:42'), checkOut: t('18:00'), lateMinutes: 42, extraMinutes: 60, overtimeMin: 60 };
  ({ r, svc } = setup({ ...past, workMinutes: 470 }));
  assert.equal((await svc.lateCovered({})).length, 0);
  ({ r, svc } = setup({ ...past, workMinutes: 498 }));
  assert.equal((await svc.lateCovered({})).length, 1); assert.equal(r.status, 'LATE'); // preview changes nothing
  assert.equal((await svc.applyLateCovered({}, ['other'])).length, 0); assert.equal(r.status, 'LATE');
  await svc.applyLateCovered({}, ['r1']);
  assert.equal(r.status, 'PRESENT'); assert.equal(r.workMinutes, 498); assert.equal(r.overtimeMin, 18);
  // Old day saved without its extra hours in the worked hours (7 h 18 m + 1 h): counted again, then Present.
  const old = { status: 'LATE', checkIn: t('10:42'), checkOut: t('18:00'), lateMinutes: 42, extraMinutes: 60, overtimeMin: 60, workMinutes: 438 };
  ({ r, svc } = setup({ ...old, events: extra('19:00', '20:00') }));
  assert.equal(await svc.settleLateDays(), 1);
  assert.equal(r.status, 'PRESENT'); assert.equal(r.workMinutes, 498); assert.equal(r.overtimeMin, 18); assert.equal(r.lateMinutes, 42); assert.equal(r.audit.action, 'attendance.late_covered');
  assert.equal(await svc.settleLateDays(), 0); // nothing left the second time
  // Not touched: 20 min extra is not enough; extra hours still running; switched off.
  for (const [ev, set] of [[extra('19:00', '19:20'), {}], [extra('19:00'), {}], [extra('19:00', '20:00'), { lateCoverEvening: false }]] as any[]) {
    ({ r, svc } = setup({ ...old, events: ev }, set));
    assert.equal(await svc.settleLateDays(), 0); assert.equal(r.status, 'LATE'); assert.equal(r.workMinutes, 438);
  }

  // Day over (12 am) with less than 8 hours: late by the missing time, also when they came on time.
  const over = async (rec: any, work: number, settings: any = {}, other: any = {}) => {
    ({ r, svc } = setup({ checkOut: t('18:00', 14), events: [], date: new Date('2026-12-14T00:00:00Z'), status: 'PRESENT', lateMinutes: 0, shortHours: true, ...rec }, { shortDayLateFrom: '2026-12-14', ...settings }, other));
    r.workMinutes = work; return svc.settleShortDays();
  };
  const on = (hm: string) => t(hm, 14);
  assert.equal(await over({ checkIn: on('10:00'), checkOut: on('17:00') }, 420), 1); // on time, left 1 h early
  assert.deepEqual([r.status, r.lateMinutes, r.workMinutes], ['LATE', 60, 420]); assert.equal(lateBalance(r, rules).remaining, 60);
  assert.equal(await svc.settleShortDays(), 0); // settled once
  await over({ checkIn: on('10:42'), checkOut: on('17:00'), status: 'LATE', lateMinutes: 42 }, 378); // 42 min late and left 1 h early
  assert.deepEqual([r.status, r.lateMinutes], ['LATE', 102]);
  await over({ checkIn: on('10:00'), checkOut: on('13:00'), status: 'HALF_DAY', shortHours: false }, 180);
  assert.deepEqual([r.status, r.lateMinutes], ['HALF_DAY', 300]);
  assert.equal(await over({ checkIn: on('10:05') }, 475), 0); assert.equal(r.status, 'PRESENT'); // within the 10 min allowance
  const early = { checkIn: on('10:00'), checkOut: on('17:00') };
  assert.equal(await over(early, 420, { shortDayLateFrom: '2026-12-18' }), 0); // before the rule started
  assert.equal(await over(early, 420, { lateCoverEvening: false }), 0);
  assert.equal(await over(early, 420, {}, { holiday: { findUnique: async () => ({}) } }), 0);
  assert.equal(await over(early, 420, {}, { leaveRequest: { findFirst: async () => ({}) } }), 0);
  assert.equal(await over({ checkIn: t('10:00', 13), checkOut: t('17:00', 13), date: new Date('2026-12-13T00:00:00Z') }, 420, { shortDayLateFrom: '2026-12-01' }), 0); // Sunday
  ({ r, svc } = setup({ ...early, shortHours: true, status: 'PRESENT', lateMinutes: 0, workMinutes: 420, date: new Date('2026-12-14T00:00:00Z') }, { shortDayLateFrom: '2026-12-14' }));
  assert.equal(await svc.settleShortDays(on('23:50')), 0); assert.equal(r.status, 'PRESENT'); // before midnight: still time to make it up
  // On time but left early: additional hours may run until midnight too.
  ({ r, svc } = setup({ ...run(), checkIn: t('10:00'), checkOut: t('17:00'), shortHours: true, lateMinutes: 0, seen: t('21:00') }));
  assert.equal(await svc.endExtraHours(t('21:00')), 0);

  // What the apps get: no late time on a full day, also while its extra hours run; other days keep it.
  const rec = (status: string, out: any = t('18:00')) => ({ status, lateMinutes: 42, checkIn: t('10:42'), checkOut: out });
  const sent = hideSettledLate({ records: [rec('PRESENT'), rec('LATE'), rec('HALF_DAY'), rec('WORKING', null)], at: t('10:00') });
  assert.deepEqual(sent.records.map((x: any) => x.lateMinutes), [0, 42, 42, 42]); assert.ok(sent.at instanceof Date);
  const live = (to: string) => hideSettledLate([{ record: rec('LATE'), day: computeDay(extra('19:00'), t('10:42'), t('18:00'), [], { ...rules, coverLate: true }, [], t(to)) }])[0].record;
  assert.equal(live('19:20').lateMinutes, 42); assert.deepEqual([live('19:50').lateMinutes, live('19:50').status], [0, 'PRESENT']);

  // Month list: 1 h late and left at 6 pm = 1 h remaining; 1 h late and stayed till 7 pm = not late; open day not counted.
  const row = (day: number, out: string | null, work: number, status: string) => ({ date: new Date(Date.UTC(2026, 11, day)), status, checkIn: t('11:00', day), checkOut: out ? t(out, day) : null, workMinutes: work, lateMinutes: 60 });
  const db: any = { setting: { findMany: async () => [] }, employee: { findMany: async () => [
    { id: 'a', name: 'A', employeeCode: '1', attendanceRules: null, shift, records: [row(16, '18:00', 420, 'LATE'), row(17, '19:00', 480, 'PRESENT'), row(18, null, 0, 'WORKING')] },
    { id: 'b', name: 'B', employeeCode: '2', attendanceRules: null, shift, records: [] }] } };
  const [a, b] = (await lateMonthFor(db, {}, '2026-12')).employees;
  assert.deepEqual([a.lateDays, a.late, a.madeUp, a.remaining], [1, 60, 0, 60]);
  assert.deepEqual(a.days.map(d => d.remaining), [60]);
  assert.deepEqual([b.lateDays, b.late, b.remaining], [0, 0, 0]);
  // Hours page: a week without a full day has nothing over it, whatever the shift's old overtime setting saved.
  const wk = (day: number, work: number, late: number, status: string) => ({ date: new Date(Date.UTC(2026, 11, day)), checkIn: t('10:00', day), checkOut: new Date(+t('10:00', day) + work * 6e4), workMinutes: work, breakMinutes: 0, lateMinutes: late, overtimeMin: work, status });
  const week = async (recs: any[]) => hoursFor({ attendanceRecord: { findMany: async () => recs }, employee: { findUnique: async () => ({ attendanceRules: null, shift: { ...shift, overtimeAfterMin: 0 } }) }, setting: { findMany: async () => [] } } as any, 'e1', 'week', '2026-12-18');
  const days3 = [wk(16, 452, 28, 'LATE'), wk(17, 163, 0, 'HALF_DAY'), wk(18, 462, 0, 'PRESENT')];
  const h = await week(days3);
  assert.deepEqual([h.totalWork, h.avgWork, h.days, h.lateDays, h.lateRemaining, h.overtime], [1077, 359, 3, 1, 28, 0]);
  const w2 = await week([...days3, wk(19, 540, 0, 'PRESENT')]); assert.deepEqual([w2.overtime, w2.overtimePending], [0, 60]); // beyond 8 h waits for approval
  console.log('late cover: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
