// Run: npx ts-node test/smart.spec.ts  (automatic attendance: the edge cases of the detection spec)
import 'reflect-metadata';
import * as assert from 'assert';
import { AttendanceService } from '../src/attendance/attendance.service';
import { cleanDetection, confidenceOf, liveStatus, resolveDetection } from '../src/attendance/detection';
import { CorrectionsController } from '../src/attendance/corrections.controller';
import { overtimeOf, resolveRules } from '../src/attendance/rules';
import { workDay } from '../src/common/time';

const DAY = new Date(Date.now() + 330 * 6e4 - 864e5).toISOString().slice(0, 10); // yesterday, office time
const t = (hm: string, next = 0) => new Date(+new Date(`${DAY}T${hm}:00+05:30`) + next * 864e5);
const at = (m: number) => ({ latitude: 17.4 + (100 + m) / 111320, longitude: 78.4 }); // m metres outside a 100 m circle
const IN = { latitude: 17.4, longitude: 78.4 }, FAR = at(1000), NEAR = at(60);
const SHIFT = { startTime: '10:00', endTime: '18:00', graceMinutes: 10, lateAfterMinutes: 10, breakMinutes: 60, breakPaid: true, maxExitMinutes: 30, maxExitsPerDay: null, exitDelayMinutes: 15, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540, weeklyOffDays: [], verifyMethod: 'EITHER', autoArrivalTime: true };

function setup(o: { rec?: any; shift?: any; detection?: any; visits?: [string, string][]; settings?: any; wifi?: boolean; half?: string; leave?: boolean } = {}) {
  const date = new Date(DAY + 'T00:00:00Z'), shift = { ...SHIFT, ...o.shift };
  const office = { id: 'o1', name: 'Office', timezone: 'Asia/Kolkata', detection: o.detection, geofence: { ...IN, radiusM: 100 } };
  const e: any = { id: 'e1', name: 'A', employeeCode: 'E1', active: true, officeId: 'o1', office, shift, attendanceRules: null };
  const S: any = { r: null, p: null, flags: [] as any[], adj: [] as any[], ask: [] as any[], notes: [] as any[], sent: [] as string[] };
  if (o.rec !== null) {
    S.r = { id: 'r1', employeeId: 'e1', date, status: 'WORKING', statusOverride: null, checkIn: t('10:00'), checkOut: null, lateMinutes: 0, shortHours: false, wfh: false, verifyStatus: 'VERIFIED', events: [{ id: 'c', type: 'CHECK_IN', at: t('10:00'), source: 'app', method: 'biometric', verify: 'VERIFIED' }], ...o.rec };
    S.p = { id: 'p1', employeeId: 'e1', date, stage: 'CHECKED_IN', zoneInside: true, zoneAt: t('10:00'), pendingKind: null, pendingAt: null, employee: e };
  }
  const visits = (o.visits || []).map(([a, b], i) => ({ id: 'v' + i, employeeId: 'e1', date, fromAt: t(a), toAt: t(b), client: 'Client', status: 'APPROVED', extraStatus: null }));
  S.visits = visits;
  const none = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, count: async () => 0 };
  const evs = () => S.r.events.sort((a: any, b: any) => +a.at - +b.at);
  const pick = (where: any = {}) => evs().filter((x: any) => (!where.type?.in || where.type.in.includes(x.type)) && (typeof where.type !== 'string' || x.type === where.type) && (!where.verify || x.verify === where.verify) && (!where.id?.in || where.id.in.includes(x.id)) && (!where.at?.lte || x.at <= where.at.lte));
  const same = (d: Date) => S.r && +S.r.date === +d;
  const prisma: any = {
    employee: { findUnique: async () => e, findUniqueOrThrow: async () => e },
    setting: { findMany: async () => Object.entries(o.settings || {}).map(([key, value]) => ({ key, value })), findUnique: async () => null },
    attendanceAdjustment: { findMany: async () => S.adj, findFirst: async () => S.adj.at(-1) ?? null, findUnique: async ({ where }: any) => S.adj.find((a: any) => a.id === where.id) ?? null, create: async ({ data }: any) => (S.adj.push({ id: 'a' + S.adj.length, ...data }), data), delete: async ({ where }: any) => { S.adj = S.adj.filter((a: any) => a.id !== where.id); } }, auditLog: { create: async () => ({}) },
    timeCorrection: { findFirst: async ({ where }: any) => S.ask.find((c: any) => (!where.id || (where.id.not ? c.id !== where.id.not : c.id === where.id)) && (!where.status || where.status.in.includes(c.status)) && (!where.fromAt || (c.fromAt < where.fromAt.lt && c.toAt > where.toAt.gt))) ?? null, create: async ({ data }: any) => { const c = { id: 'c' + S.ask.length, status: 'PENDING', adjustmentId: null, employee: e, ...data }; S.ask.push(c); return c; }, update: async ({ where, data }: any) => Object.assign(S.ask.find((c: any) => c.id === where.id), data), updateMany: async ({ where, data }: any) => { const l = S.ask.filter((c: any) => c.id === where.id && c.status === where.status); l.forEach((c: any) => Object.assign(c, data)); return { count: l.length }; } },
    leaveRequest: { findFirst: async ({ where }: any) => (o.leave && where.half === null ? { id: 'l1', half: null, lopDates: [] } : o.half && where.half?.not === null ? { half: o.half } : null), findMany: async () => [] }, holiday: none, deviceRegistration: { count: async () => 1 },
    officeWifi: { findMany: async () => (o.wifi ? [{ bssid: 'aa:bb:cc:dd:ee:ff', publicIp: null }] : []) },
    clientVisit: { findMany: async () => visits, findFirst: async ({ where }: any) => visits.find(v => v.fromAt <= where.fromAt.lte && v.toAt >= where.toAt.gte) ?? null },
    notification: { count: async ({ where }: any) => S.notes.filter((n: any) => n.type === where.type).length, findMany: async ({ where }: any) => S.notes.filter((n: any) => n.type === where.type).reverse() },
    attendanceException: { findUnique: async ({ where }: any) => S.flags.find((f: any) => f.kind === where.employeeId_date_kind.kind) ?? null, create: async ({ data }: any) => S.flags.push(data), deleteMany: async ({ where }: any) => { S.flags = S.flags.filter((f: any) => f.kind !== where.kind); } },
    presence: {
      findUnique: async () => (S.p ? { ...S.p } : null), findMany: async ({ where }: any) => (S.p && (where.pendingAt ? S.p.pendingAt : where.stage?.in.includes(S.p.stage)) ? [{ ...S.p }] : []),
      updateMany: async ({ data }: any) => S.p && Object.assign(S.p, data), update: async ({ data }: any) => Object.assign(S.p, data),
      create: async ({ data }: any) => (S.p = { id: 'p1', employee: e, ...data }), upsert: async ({ create, update }: any) => (S.p = S.p ? Object.assign(S.p, update) : { id: 'p1', employee: e, ...create }),
    },
    attendanceEvent: {
      findUnique: async ({ where }: any) => S.r?.events.find((x: any) => where.clientId && x.clientId === where.clientId) ?? null, findFirst: async ({ where, orderBy }: any) => (orderBy?.at === 'asc' ? pick(where) : pick(where).reverse())[0] ?? null,
      findMany: async ({ where }: any) => pick(where).map((x: any) => ({ ...x, employeeId: 'e1', record: { date }, employee: e })),
      create: async ({ data }: any) => { const x = { id: 'x' + S.r.events.length, ...data }; S.r.events.push(x); return x; }, updateMany: async ({ where, data }: any) => pick(where).forEach((x: any) => Object.assign(x, data)),
    },
    attendanceRecord: {
      findUnique: async ({ where, include }: any) => (same(where.employeeId_date?.date ?? date) ? { ...S.r, events: include?.events?.where ? pick(include.events.where).reverse() : [...evs()] } : null), findUniqueOrThrow: async () => (evs(), S.r),
      findMany: async () => (S.r && !S.r.checkOut ? [{ ...S.r, employee: e, events: [...evs()].reverse() }] : []), update: async ({ data }: any) => Object.assign(S.r, data),
      upsert: async ({ create }: any) => (S.r = { id: 'r1', statusOverride: null, events: [], ...create }),
    },
  };
  const notify: any = { emitAdmins() {}, toEmployee: async (_: string, type: string) => { S.sent.push(type); S.notes.push({ type, createdAt: S.now || new Date() }); }, toAdmins: async () => {} };
  const svc = new AttendanceService(prisma, notify, { setting: async (k: string, d: any) => o.settings?.[k] ?? (k === 'shortDayLateFrom' ? '2026-12-01' : d), absenceDeduct: async () => 'LEAVE' } as any);
  prisma.attendanceEvent.update = async ({ where, data }: any) => Object.assign(S.r.events.find((x: any) => x.id === where.id), data); prisma.attendanceEvent.deleteMany = async ({ where }: any) => { S.r.events = S.r.events.filter((x: any) => (where.id ? !where.id.in.includes(x.id) : false)); };
  const go = async (when: string | Date, p: any, x: any = {}) => {
    const T = typeof when === 'string' ? t(when) : when, real = Date.now; Date.now = () => +T + 1000; // the report arrives now
    try { return (await svc.zone('e1', { at: T, ...p, accuracyM: 12, ...x } as any)).action; } finally { Date.now = real; }
  };
  const sessions = async (now: Date) => (await svc.sessions(S.r, shift, 'Asia/Kolkata', now)).map(s => [s.type, s.minutes, s.status]);
  const parts = (now: Date) => svc.partsOf({ ...S.r, adjustments: S.adj }, visits, shift, 'Asia/Kolkata', 480, now).map(p => [p.kind, p.minutes]);
  const ask = new CorrectionsController(prisma, notify, svc);
  return { S, svc, go, sessions, parts, ask };
}
const kinds = (x: any) => x.S.flags.map((f: any) => f.kind).sort();

(async () => {
  // 4-6, 22: leaves and returns several times; each stay is a session; the first check-in is kept; repeated reports do nothing.
  let x = setup();
  assert.equal(await x.go('13:00', FAR), 'break_start'); assert.equal(await x.go('13:01', FAR), 'none');
  assert.equal(await x.go('14:00', IN), 'break_end'); assert.equal(await x.go('14:01', IN), 'none');
  assert.equal(await x.go('15:00', FAR), 'break_start'); assert.equal(await x.go('15:30', IN), 'break_end');
  assert.equal(+x.S.r.checkIn, +t('10:00'));
  assert.deepEqual(await x.sessions(t('16:00')), [['NORMAL', 180, 'CLOSED'], ['NORMAL', 60, 'CLOSED'], ['NORMAL', 30, 'OPEN']]);
  // Return: fingerprint is asked, the time counts anyway; confirming clears it; not confirming is shown to the admin.
  assert.ok(x.S.sent.includes('verify_return')); assert.equal(x.S.r.events.filter((e: any) => e.verify === 'UNVERIFIED').length, 2);
  await x.svc.flagUnconfirmed(t('16:30')); assert.deepEqual(kinds(x), ['RETURN_NOT_CONFIRMED']);
  await assert.rejects(x.svc.verifyReturn('e1', {}), /fingerprint/); // 17: biometric failed = nothing confirmed
  const real = Date; const RD: any = class extends Date { constructor(...a: any[]) { a.length ? super(...(a as [any])) : super(+t('16:40')); } static now() { return +t('16:40'); } };
  (global as any).Date = RD; try { assert.equal((await x.svc.verifyReturn('e1', { method: 'biometric' })).confirmed, 2); } finally { (global as any).Date = real; }
  assert.deepEqual(kinds(x), []); assert.ok(x.S.r.events.every((e: any) => e.verify === 'VERIFIED'));
  // A short step out (under 15 min) asks for nothing. Asking can be switched off per office. Old app versions are not asked.
  x = setup(); await x.go('13:00', FAR); await x.go('13:10', IN); assert.ok(!x.S.sent.includes('verify_return'));
  x = setup({ detection: { reverifyOnReturn: false } }); await x.go('13:00', FAR); await x.go('14:00', IN); assert.ok(!x.S.sent.includes('verify_return'));
  x = setup(); await x.go('13:00', FAR, { accuracyM: undefined }); await x.go('14:00', IN, { accuracyM: undefined }); assert.ok(!x.S.sent.includes('verify_return'));

  // False exits: just outside waits 3 min; back inside cancels it; confirmed = the first moment outside counts.
  x = setup();
  assert.equal(await x.go('13:00', NEAR), 'confirming_exit'); assert.equal(await x.go('13:02', IN), 'none'); assert.equal(x.S.p.pendingKind, null);
  assert.equal(await x.go('14:00', NEAR), 'confirming_exit'); assert.equal(await x.go('14:02', NEAR), 'confirming_exit'); assert.equal(await x.go('14:04', NEAR), 'break_start');
  assert.equal(+x.S.r.events.at(-1).at, +t('14:00'));
  // 11, 24: seen outside once, then silence: not at once, after 10 min it counts and is flagged.
  x = setup(); await x.go('13:00', NEAR);
  assert.equal(await x.svc.confirmPending(t('13:05')), 0); assert.equal(await x.svc.confirmPending(t('13:10')), 1);
  assert.equal(+x.S.r.events.at(-1).at, +t('13:00')); assert.equal(x.S.r.events.at(-1).confidence, 'LOW'); assert.deepEqual(kinds(x), ['UNSURE_EXIT']);
  // 11: GPS gone or far too inexact: nothing changes.
  x = setup(); assert.equal(await x.go('13:00', at(150), { accuracyM: 400 }), 'uncertain'); assert.equal(await x.go('13:05', {}), 'none'); assert.equal(x.S.r.events.length, 1);
  // 12: office WiFi keeps someone in although GPS drifts; losing WiFi alone is not leaving; far GPS on office WiFi is flagged.
  x = setup({ wifi: true }); const W = { bssid: 'aa:bb:cc:dd:ee:ff' };
  assert.equal(await x.go('13:00', NEAR, W), 'none'); assert.equal(await x.go('13:05', IN), 'none'); assert.equal(x.S.r.events.length, 1);
  await x.go('13:10', FAR, W); assert.deepEqual(kinds(x), ['SIGNALS_CONFLICT']);
  // 13, 22: kept on the phone without internet, sent later: right times, and the same report twice counts once.
  x = setup(); await x.go('13:00', NEAR, { offline: true, clientId: 'q1' }); assert.equal(await x.go('13:00', NEAR, { offline: true, clientId: 'q1' }), 'duplicate');
  assert.equal(await x.go('14:00', IN, { offline: true, clientId: 'q2' }), 'break_end'); assert.equal(x.S.r.events.length, 3);
  // Fake location and impossible jumps are flagged; fake location records nothing.
  x = setup(); assert.equal(await x.go('13:00', FAR, { mocked: true }), 'mock'); assert.equal(x.S.r.events.length, 1); assert.deepEqual(kinds(x), ['MOCK_LOCATION']);
  x = setup(); await x.go('13:00', IN); await x.go('13:02', { latitude: 18.4, longitude: 78.4 }); assert.deepEqual(kinds(x), ['LOCATION_JUMP']);
  // Automatic check-out switched off for an office.
  x = setup({ detection: { autoExit: false } }); assert.equal(await x.go('13:00', FAR), 'none'); assert.equal(x.S.r.events.length, 1);

  // 7, 8 (A, C): in the office at 18:00: told once the shift is complete, no check-out needed; leaving at 19:00 gives 1 h additional.
  x = setup(); await x.go('18:10', IN); await x.svc.autoClose(t('18:15')); await x.svc.autoClose(t('18:20'));
  assert.equal(x.S.r.checkOut, null); assert.equal(x.S.sent.filter((s: string) => s === 'shift_completed').length, 1);
  assert.equal(await x.go('19:00', FAR), 'checked_out'); assert.equal(+x.S.r.checkOut, +t('19:00')); assert.equal(x.S.r.workMinutes, 540);
  assert.deepEqual(await x.sessions(t('20:00')), [['NORMAL', 480, 'CLOSED'], ['ADDITIONAL', 60, 'CLOSED']]);
  // 9, 10 (B, D): left at 17:00, closed at 17:00; back at 19:00 as additional time with fingerprint asked; leaving ends it.
  x = setup(); await x.go('17:00', FAR); await x.svc.autoClose(t('18:00')); assert.equal(+x.S.r.checkOut, +t('17:00')); assert.equal(x.S.r.workMinutes, 420);
  assert.equal(await x.go('19:00', IN), 'extra_start'); assert.ok(x.S.sent.includes('verify_return')); assert.equal(await x.go('20:00', FAR), 'extra_end');
  assert.deepEqual(await x.sessions(t('21:00')), [['NORMAL', 420, 'CLOSED'], ['ADDITIONAL', 60, 'CLOSED']]); assert.equal(x.S.r.workMinutes, 480);
  // Arrived in the middle of the day (14:00) and verified once: late and short are counted; after that everything is automatic.
  // Left at 17:00, seen at the office at 18:30 (after the shift): checked in by itself; left at 20:00: checked out by itself.
  x = setup({ rec: null }); x.S.p = { id: 'p1', employeeId: 'e1', date: new Date(DAY + 'T00:00:00Z'), stage: 'ARRIVED', arrivedAt: t('14:00'), distanceM: 20, employee: (await (x.svc as any).prisma.employee.findUnique()) };
  await x.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: t('14:05'), ...IN } as any); assert.equal(x.S.r.lateMinutes, 240);
  assert.equal(await x.go('17:00', FAR), 'break_start'); await x.svc.autoClose(t('18:05')); assert.equal(x.S.r.workMinutes, 180);
  assert.equal(await x.go('18:30', IN), 'extra_start'); assert.equal(await x.go('20:00', FAR), 'extra_end'); assert.equal(x.S.r.workMinutes, 270);
  const dn: any = await x.svc.dayNumbers(x.S.r, t('21:00')); assert.deepEqual([dn.inShift, dn.afterShift, dn.targetMinutes - dn.workMinutes], [180, 90, 210]);
  // Nobody is checked in after the shift without having verified that day.
  x = setup({ rec: null }); assert.equal(await x.go('18:30', IN), 'presence'); assert.equal(x.S.r, null);
  // Back after checking out, with automatic return switched off: asked to check in, once. Never asked while still at the desk.
  x = setup({ detection: { autoReturn: false } }); x.S.r.checkOut = t('13:00'); assert.equal(await x.go('13:05', IN), 'none'); assert.ok(!x.S.sent.includes('verify_checkin'));
  await x.go('13:20', FAR); assert.equal(await x.go('14:00', IN), 'ask_check_in'); assert.equal(x.S.sent.filter((s: string) => s === 'verify_checkin').length, 1);
  // 23 (E): phone off since noon: closed at the shift end and flagged, the leaving time is not made up.
  x = setup(); await x.go('12:00', IN); await x.svc.autoClose(t('18:15')); assert.equal(+x.S.r.checkOut, +t('18:00')); assert.deepEqual(kinds(x), ['NO_LOCATION_AT_END']);

  // 21: client visit 12-17 (5 h). Back at 14:00 already: checked in again then, nothing counted twice. Out again 15:00-16:00
  // within the approved hours: a second trip. All of it is work: 10:00-18:00.
  x = setup({ visits: [['12:00', '17:00']] });
  await x.go('12:00', FAR); assert.equal(await x.go('14:00', IN), 'break_end');
  assert.equal(await x.go('15:00', FAR), 'break_start'); assert.equal(await x.go('16:00', IN), 'break_end');
  assert.deepEqual(await x.sessions(t('16:30')), [['NORMAL', 120, 'CLOSED'], ['VISIT', 120, 'CLOSED'], ['NORMAL', 60, 'CLOSED'], ['VISIT', 60, 'CLOSED'], ['NORMAL', 30, 'OPEN']]);
  assert.equal(await x.go('18:00', FAR), 'checked_out'); assert.equal(x.S.r.workMinutes, 480); assert.equal(x.S.r.visitMinutes, 180);

  // 1-3: morning. Nobody is checked in without confirming: reminded three times at most, shown to the admin after an hour.
  const morning = async (arrive: string, settings: any = {}) => { const m = setup({ rec: null, settings }); m.S.p = { id: 'p1', employeeId: 'e1', date: new Date(DAY + 'T00:00:00Z'), stage: 'ARRIVED', arrivedAt: t(arrive), distanceM: 20, employee: (await (m.svc as any).prisma.employee.findUnique()) }; return m; };
  x = await morning('09:50');
  for (const h of ['10:00', '10:10', '10:20', '10:45', '11:10', '12:00']) { x.S.now = t(h); await x.svc.autoCheckIns(t(h)); }
  assert.equal(x.S.r, null); assert.equal(x.S.sent.filter((s: string) => s === 'verify_checkin').length, 3); assert.deepEqual(kinds(x), ['ARRIVED_NOT_CONFIRMED']);
  // Confirmed later: the arrival time is the check-in. 09:50 and 10:00 are on time, 10:30 is 30 min late.
  for (const [arrive, late] of [['09:50', 0], ['10:00', 0], ['10:30', 30]] as [string, number][]) {
    x = await morning(arrive); const T = +t(arrive) + 20 * 60e3;
    await x.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: new Date(T), ...IN } as any);
    assert.equal(+x.S.r.checkIn, +t(arrive)); assert.equal(x.S.r.lateMinutes, late); assert.equal(x.S.r.verifyStatus, 'VERIFIED');
  }
  await assert.rejects(x.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: t('11:00'), ...IN } as any), /Already checked in/);
  x = await morning('10:00'); await assert.rejects(x.svc.punch('e1', { type: 'CHECK_IN', at: t('10:20'), ...IN } as any), /Confirm with fingerprint/); assert.equal(x.S.r, null);
  // On leave but at the office: asked to check in (nothing for the admin to check); checking in works and the leave is given back.
  x = setup({ rec: null, leave: true }); x.S.p = { id: 'p1', employeeId: 'e1', date: new Date(DAY + 'T00:00:00Z'), stage: 'ARRIVED', arrivedAt: t('10:00'), distanceM: 20, employee: (await (x.svc as any).prisma.employee.findUnique()) };
  for (const h of ['10:10', '11:30']) { x.S.now = t(h); await x.svc.autoCheckIns(t(h)); }
  assert.equal(x.S.r, null); assert.equal(x.S.sent.filter((s: string) => s === 'verify_checkin').length, 2); assert.deepEqual(kinds(x), []);
  await x.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: t('10:05'), ...IN } as any); assert.equal(await x.go('18:00', FAR), 'checked_out');
  assert.deepEqual([x.S.r.status, x.S.r.leaveUsed], ['PRESENT', 0]);
  // The old way can be switched back on.
  x = await morning('10:00', { mustVerifyCheckIn: false }); await x.svc.autoCheckIns(t('10:05')); assert.equal(x.S.r.verifyStatus, 'UNVERIFIED');

  // The day in parts: 10-13 worked, 13-14 client visit, never came back: 14-18 is loss of pay.
  x = setup({ visits: [['13:00', '14:00']] }); await x.go('13:00', FAR);
  assert.deepEqual(x.parts(t('15:00')), [['WORK', 180], ['VISIT', 60], ['OUT', 60]]); // not finished yet: just out
  await x.svc.endVisits(t('14:15')); assert.equal(+x.S.r.checkOut, +t('14:00')); assert.equal(x.S.r.workMinutes, 240);
  assert.deepEqual(x.parts(t('23:00')), [['WORK', 180], ['VISIT', 60], ['LOP', 240]]);
  // Came back in the evening and made it up: nothing is loss of pay.
  await x.go('18:30', IN); await x.go('22:30', FAR); assert.equal(x.S.r.workMinutes, 480); assert.deepEqual(x.parts(t('23:00')), [['WORK', 180], ['VISIT', 60], ['OUT', 240], ['EXTRA', 240]]);

  // 5 h client visit (13-18) approved, away only 1 h. Back in the office on its WiFi without any GPS: the visit ends there,
  // checked in again with the popup; 1 h counts as client visit and the rest as office work.
  const WIFI = { bssid: 'aa:bb:cc:dd:ee:ff', latitude: undefined, longitude: undefined, accuracyM: undefined, wifiOnly: true };
  x = setup({ wifi: true, visits: [['13:00', '18:00']] }); await x.go('13:00', FAR);
  assert.equal(await x.go('13:40', WIFI, { ...WIFI, bssid: '11:22:33:44:55:66' }), 'none'); assert.equal(x.S.p.zoneInside, false); assert.equal(+x.S.p.zoneAt, +t('13:00')); // the client's WiFi says nothing
  assert.equal(await x.go('14:00', WIFI, WIFI), 'break_end'); assert.ok(x.S.sent.includes('verify_return'));
  assert.deepEqual(x.parts(t('15:00')), [['WORK', 180], ['VISIT', 60], ['WORK', 60]]);
  // First arrival of the day on the office WiFi without GPS: the arrival time counts as check-in.
  const first = setup({ rec: null, wifi: true }); assert.equal(await first.go('09:55', WIFI, WIFI), 'presence'); assert.equal(+first.S.p.arrivedAt, +t('09:55')); assert.ok(first.S.p.distanceM != null && first.S.p.distanceM < 1);
  await first.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: t('10:20'), ...IN } as any); assert.equal(+first.S.r.checkIn, +t('09:55')); assert.equal(first.S.r.lateMinutes, 0);
  // After the shift the WiFi alone keeps them in the office: extra time goes on, and counts live up to now.
  assert.equal(await x.go('18:10', WIFI, WIFI), 'none'); assert.equal(await x.svc.autoClose(t('18:15')), 0);
  assert.equal(await x.go('18:55', WIFI, WIFI), 'none'); assert.equal(await x.svc.autoClose(t('19:00')), 0);
  const run: any = (await x.svc.liveDays([x.S.r], t('19:00'))).get('r1'); assert.deepEqual([run.workMinutes, run.afterShift, run.visitMinutes], [540, 60, 60]);
  assert.equal((await x.svc.liveDays([x.S.r], t('09:00', 1))).size, 0); // the next day nothing is guessed
  assert.equal(await x.go('19:30', FAR), 'checked_out'); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes], [570, 60]); assert.deepEqual(x.parts(t('23:00')), [['WORK', 180], ['VISIT', 60], ['WORK', 240], ['EXTRA', 90]]);
  assert.equal((await x.svc.liveDays([x.S.r], t('20:00'))).size, 0); // finished
  // Not seen on the office WiFi any more (home WiFi instead): closed at the last time they were seen.
  x = setup({ wifi: true }); await x.go('18:20', WIFI, WIFI); await x.go('18:40', WIFI, { ...WIFI, bssid: '11:22:33:44:55:66' }); assert.equal(await x.svc.autoClose(t('19:00')), 1); assert.equal(+x.S.r.checkOut, +t('18:20'));
  // Came back after check-out in the evening, still there: the running extra time is in the total.
  x = setup({ wifi: true }); await x.go('18:05', FAR); assert.equal(await x.go('19:00', WIFI, WIFI), 'extra_start'); const ev: any = (await x.svc.liveDays([x.S.r], t('19:20'))).get('r1'); assert.deepEqual([ev.workMinutes, ev.extraMinutes, ev.afterShift], [505, 20, 25]);

  // Where they are right now, through a whole visit day. Left at 13:00 without a visit; asked for it at 13:10; approved later.
  const V = (a: string, b: string, status = 'APPROVED', more: any = {}) => ({ id: 'v', client: 'City Mall', status, fromAt: t(a), toAt: t(b), ...more });
  const day1 = [{ type: 'CHECK_IN', at: t('10:00') }, { type: 'BREAK_START', at: t('13:00'), source: 'geofence', method: 'auto' }], open = { checkIn: t('10:00'), checkOut: null as Date | null };
  const is = (now: string, vs: any[], evs: any[] = day1, rec = open) => { const s = liveStatus(rec, evs, vs, t('18:00'), t(now))!; return [s.state, +s.since === +t('13:00') ? '13:00' : +s.since === +t('15:00') ? '15:00' : +s.since === +t('14:00') ? '14:00' : +s.since === +t('10:00') ? '10:00' : '?', s.after ?? s.client ?? s.visitNow]; };
  assert.deepEqual(is('12:00', [], [day1[0]]), ['OFFICE', '10:00', null]); assert.deepEqual(is('12:00', [V('11:00', '13:00')], [day1[0]]), ['OFFICE', '10:00', 'City Mall']); // visit time, still in the office
  assert.deepEqual(is('13:05', []), ['OUT', '13:00', null]); assert.deepEqual(is('13:10', [V('13:00', '15:00', 'PENDING')]), ['VISIT_WAITING', '13:00', 'City Mall']); assert.deepEqual(is('13:30', [V('13:00', '15:00')]), ['VISIT', '13:00', 'City Mall']);
  assert.deepEqual(is('15:05', [V('13:00', '15:00')]), ['OUT', '15:00', 'City Mall']); // time over, not back
  assert.deepEqual(is('15:05', [V('13:00', '15:00', 'APPROVED', { extraTo: t('16:00'), extraStatus: 'PENDING' })]), ['VISIT_WAITING', '15:00', 'City Mall']);
  assert.deepEqual(is('15:30', [V('13:00', '15:00')], day1, { ...open, checkOut: t('15:00') }), ['OUT', '15:00', 'City Mall']); assert.equal(is('18:30', [V('13:00', '15:00')], day1, { ...open, checkOut: t('15:00') })[0], 'CHECKED_OUT');
  assert.deepEqual(is('14:30', [V('13:00', '15:00')], [...day1, { type: 'BREAK_END', at: t('14:00'), source: 'geofence' }]), ['OFFICE', '14:00', 'City Mall']); // back in the middle
  assert.equal(is('13:30', [V('13:00', '15:00')], [day1[0], { type: 'BREAK_START', at: t('13:00'), source: 'app' }])[0], 'BREAK'); assert.equal(is('13:30', [V('13:00', '15:00', 'CANCELLED')])[0], 'OUT');

  // A client visit after the shift: approved 19:30-19:55. Left at 19:28 (checked out, the shift was over), back at 19:36.
  x = setup({ visits: [['19:30', '19:55']] }); assert.equal(await x.go('19:28', FAR), 'checked_out'); // (this test runs a day later, so closing the day already counts the whole visit)
  const later: any = (await x.svc.liveDays([x.S.r], t('19:34'))).get('r1'); assert.deepEqual([later.workMinutes, later.visitMinutes], [572, 4]);
  assert.equal(await x.go('19:36', IN), 'extra_start'); assert.equal(await x.svc.countLaterVisits(t('20:10')), 0); // still in the office: counted when they leave
  assert.equal(await x.go('20:30', FAR), 'extra_end'); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes, x.S.r.extraMinutes], [628, 6, 54]);
  assert.deepEqual(x.parts(t('23:00')), [['WORK', 480], ['EXTRA', 88], ['VISIT', 6], ['EXTRA', 54]]);
  const n2: any = await x.svc.dayNumbers(x.S.r, t('23:00')); assert.deepEqual([n2.inShift, n2.afterShift], [480, 148]);
  // Did not come back: the approved time counts once the visit is over, and only once.
  x = setup({ visits: [['19:30', '19:55']] }); await x.go('19:28', FAR); x.S.r.workMinutes = 568; x.S.r.visitMinutes = 0;
  assert.equal(await x.svc.countLaterVisits(t('20:00')), 1); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes], [593, 25]); assert.equal(await x.svc.countLaterVisits(t('20:05')), 0);
  assert.equal(liveStatus({ checkIn: t('10:00'), checkOut: t('19:28') }, [], [V('19:30', '19:55')], t('18:00'), t('19:40'))!.state, 'VISIT');

  // Straight to the client in the morning, no check-in anywhere: 10:00-12:00 approved. At the start they are checked in at the client.
  const gone = (o: any) => { const m = setup({ rec: null, ...o }); m.S.p = null; return m; };
  x = gone({ visits: [['10:00', '12:00']] }); assert.equal(await x.svc.startVisits(t('10:04')), 1); assert.equal(await x.svc.startVisits(t('10:09')), 0);
  assert.deepEqual([+x.S.r.checkIn, x.S.r.lateMinutes, x.S.r.verifyStatus], [+t('10:00'), 0, 'VERIFIED']); assert.ok(x.S.sent.includes('visit_started'));
  assert.equal(await x.go('11:30', IN), 'break_end'); assert.deepEqual(x.parts(t('12:30')), [['VISIT', 90], ['WORK', 60]]); // in the office half an hour before its end
  assert.equal(await x.go('18:00', FAR), 'checked_out'); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes, x.S.r.status], [480, 90, 'PRESENT']);
  // The phone asks to check in at the office instead: that also goes on with the same day.
  x = gone({ visits: [['10:00', '12:00']] }); await x.svc.startVisits(t('10:04')); await x.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: t('12:10'), ...IN } as any);
  assert.equal(+x.S.r.checkIn, +t('10:00')); assert.deepEqual(x.parts(t('13:10')), [['VISIT', 120], ['WORK', 60]]);
  // The whole day at the client, never at the office: a full day.
  x = gone({ visits: [['10:00', '18:00']] }); await x.svc.startVisits(t('10:04')); assert.equal(await x.svc.endVisits(t('18:15')), 1); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes, x.S.r.status], [480, 480, 'PRESENT']);
  // Approved only in the evening: the same day, at once. Taken back: no attendance from it.
  x = gone({ visits: [['10:00', '18:00']] }); await x.svc.visitCheckIn('e1', new Date(DAY + 'T00:00:00Z')); assert.deepEqual([x.S.r.workMinutes, +x.S.r.checkOut], [480, +t('18:00')]);
  // Checked in at the office at 12:00 after a visit 10:00-11:30: not late for the visit, only for the half hour after it.
  x = gone({ visits: [['10:00', '11:30']] }); await x.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: t('12:00'), ...IN } as any); assert.equal(x.S.r.lateMinutes, 30);
  assert.deepEqual(x.parts(t('13:00')), [['VISIT', 90], ['OUT', 30], ['WORK', 60]]); await x.go('18:00', FAR); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes], [450, 90]);
  // The approval is taken back. Never came: no attendance. Came at 11:30: that is the check-in now, 90 min late.
  const gate = { employeeId: 'e1', date: new Date(DAY + 'T00:00:00Z'), fromAt: t('10:00'), toAt: t('12:00'), status: 'REJECTED' };
  x = gone({ visits: [['10:00', '12:00']] }); await x.svc.startVisits(t('10:04')); x.S.visits.length = 0; await x.svc.applyVisit(gate); assert.deepEqual([x.S.r.checkIn, x.S.r.status, x.S.r.workMinutes, x.S.r.events.length], [null, 'ABSENT', 0, 0]);
  x = gone({ visits: [['10:00', '12:00']] }); await x.svc.startVisits(t('10:04')); await x.go('11:30', IN); x.S.visits.length = 0; await x.svc.applyVisit(gate); assert.deepEqual([+x.S.r.checkIn, x.S.r.lateMinutes], [+t('11:30'), 90]); await x.go('18:00', FAR); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes], [390, 0]);
  // Approved 13:00-18:00, but in the office until 14:00: that hour is office work; out after it = client visit for the remaining hours,
  // without any check-in or check-out. Back 16:00-16:30: office again.
  x = setup({ visits: [['13:00', '18:00']] }); await x.go('13:30', IN); await x.go('14:00', FAR); await x.go('16:00', IN); await x.go('16:30', FAR); assert.equal(await x.svc.endVisits(t('18:15')), 1);
  assert.deepEqual(x.parts(t('23:00')), [['WORK', 240], ['VISIT', 120], ['WORK', 30], ['VISIT', 90]]); assert.deepEqual([x.S.r.workMinutes, x.S.r.visitMinutes, x.S.r.status], [480, 210, 'PRESENT']);
  // At the office already, only not confirmed: not checked in by the visit.
  x = setup({ rec: null, visits: [['10:00', '12:00']] }); x.S.p = { id: 'p1', stage: 'ARRIVED', arrivedAt: t('09:50') }; assert.equal(await x.svc.startVisits(t('10:04')), 0);

  // Came early at 09:30 and stayed until 19:00: 30 min before the shift, 8 h in it, 1 h after it, all of that day only.
  x = setup({ rec: { checkIn: t('09:30'), events: [{ id: 'c', type: 'CHECK_IN', at: t('09:30'), source: 'app' }] } }); await x.go('19:00', FAR);
  const early: any = await x.svc.dayNumbers(x.S.r, t('23:00')); assert.deepEqual([early.workMinutes, early.beforeShift, early.inShift, early.afterShift], [570, 30, 480, 60]);
  x = setup(); await x.go('18:00', FAR); const onTime: any = await x.svc.dayNumbers(x.S.r, t('23:00')); assert.deepEqual([onTime.beforeShift, onTime.inShift], [0, 480]);

  // Came late (10:30), a break by button, and out of the office: each has its own colour. Late stays late also on a short day.
  x = setup({ rec: { checkIn: t('10:30'), lateMinutes: 30 } });
  x.S.r.events = [{ id: 'c', type: 'CHECK_IN', at: t('10:30'), source: 'app' }, { id: 'b1', type: 'BREAK_START', at: t('13:00'), source: 'app' }, { id: 'b2', type: 'BREAK_END', at: t('13:30'), source: 'app' }];
  assert.deepEqual(x.parts(t('14:00')), [['LATE', 30], ['WORK', 150], ['BREAK', 30], ['WORK', 30]]);
  await x.go('15:00', FAR); await x.go('16:00', IN); await x.go('18:00', FAR); x.S.r.status = 'LATE';
  assert.deepEqual(x.parts(t('23:00')), [['LATE', 30], ['WORK', 150], ['BREAK', 30], ['WORK', 90], ['LOP', 60], ['WORK', 120]]);
  // Time correction: came at 10:30 (phone was late to record), left 17:00-18:00 for the bank. Asks for both; the admin approves one after the other.
  const me: any = { kind: 'employee', id: 'e1' }, boss: any = { kind: 'admin', id: 'a1', role: 'SUPER_ADMIN' }, sameMonth = DAY.slice(0, 7) === new Date(Date.now() + 330 * 6e4).toISOString().slice(0, 7);
  x = setup({ rec: { checkIn: t('10:30'), lateMinutes: 30, arrivalLateMin: 30, events: [{ id: 'c', type: 'CHECK_IN', at: t('10:30'), source: 'app' }] } }); await x.go('17:00', FAR); await x.svc.autoClose(t('18:15')); assert.equal(x.S.r.workMinutes, 390);
  if (sameMonth) { // the first day of a month: yesterday was the month before, and can not be asked for
    const q = (from: string, to: string, more: any = {}) => ({ date: DAY, from, to, reason: 'Was in the office', ...more });
    await assert.rejects(x.ask.ask(me, q('10:30', '10:00')), /after the start/); await assert.rejects(x.ask.ask(me, q('10:00', '10:30', { reason: '' })), /Write the reason/); await assert.rejects(x.ask.ask(me, q('10:00', '10:30', { date: '2020-01-05' })), /last day of the month/);
    await x.ask.ask(me, q('10:00', '10:30')); await assert.rejects(x.ask.ask(me, q('10:15', '10:45')), /already asked/); assert.equal(x.S.r.workMinutes, 390); // waiting changes nothing
    await x.ask.edit(me, 'c0', q('10:00', '10:30', { reason: 'Meeting at the gate' })); assert.equal(x.S.ask[0].reason, 'Meeting at the gate');
    await x.ask.decide(boss, 'c0', { status: 'APPROVED' }); assert.deepEqual([x.S.r.workMinutes, x.S.r.arrivalLateMin], [420, 0]); assert.deepEqual(x.parts(t('23:00')).slice(0, 2), [['MARKED', 30], ['WORK', 390]]);
    await assert.rejects(x.ask.cancel(me, 'c0'), /Only waiting/); await assert.rejects(x.ask.decide(boss, 'c0', { status: 'APPROVED' }), /already approved/);
    await x.ask.ask(me, q('17:00', '18:00')); await x.ask.decide(boss, 'c1', { status: 'APPROVED', from: '17:00', to: '17:30' }); assert.equal(x.S.r.workMinutes, 450); // the admin gives half of it
    await x.ask.decide(boss, 'c0', { status: 'REJECTED', note: 'no' }); assert.equal(x.S.r.arrivalLateMin, 30); assert.equal(x.S.r.workMinutes, 420); // approval taken back
    await x.ask.ask(me, q('10:00', '10:30')); await x.ask.cancel(me, 'c2'); assert.equal(x.S.ask[2].status, 'CANCELLED');
  }
  // Time marked by the admin that is counted anyway (extra hours, a visit after the check-out) is not counted twice.
  x = setup(); await x.go('18:00', FAR); await x.go('18:30', IN); await x.go('19:30', FAR); assert.equal(x.S.r.workMinutes, 540); await x.svc.addWorkedTime('a1', 'e1', DAY, [{ from: '18:00', to: '19:30' }], 'x'); assert.equal(x.S.r.workMinutes, 570);

  // Not here yet: late until now, at most until the shift end; nothing in the allowed minutes, on leave, or for another day.
  x = setup({ rec: null }); const late = async (now: Date) => (await x.svc.notHereYet('e1', DAY, now)).map(p => p.minutes);
  assert.deepEqual([await late(t('10:05')), await late(t('11:15')), await late(t('20:00')), await late(t('11:00', 1))], [[], [75], [480], []]);
  x = setup({ rec: null, leave: true }); assert.deepEqual(await late(t('11:15')), []);

  // Half-day leave: 4 h are a full day. First half off: 14:00 is on time, 14:30 is 30 min late. Second half off: may leave at 14:00.
  const half = async (h: string, arrive: string) => { const m = setup({ rec: null, half: h }); m.S.p = { id: 'p1', employeeId: 'e1', date: new Date(DAY + 'T00:00:00Z'), stage: 'ARRIVED', arrivedAt: t(arrive), distanceM: 20, employee: (await (m.svc as any).prisma.employee.findUnique()) }; await m.svc.punch('e1', { type: 'CHECK_IN', method: 'biometric', at: new Date(+t(arrive) + 60e3), ...IN } as any); return m; };
  x = await half('FIRST', '14:00'); assert.equal(x.S.r.lateMinutes, 0); await x.go('18:00', FAR);
  assert.deepEqual([x.S.r.status, x.S.r.workMinutes, x.S.r.leaveHalf], ['PRESENT', 240, 'FIRST']); assert.deepEqual(x.parts(t('23:00')), [['LEAVE', 240], ['WORK', 240]]);
  x = await half('FIRST', '14:30'); assert.equal(x.S.r.lateMinutes, 30); await x.go('18:00', FAR); assert.equal(x.S.r.status, 'LATE');
  x = await half('SECOND', '10:00'); await x.go('14:00', FAR); await x.svc.autoClose(t('18:15')); assert.deepEqual([x.S.r.status, x.S.r.workMinutes], ['PRESENT', 240]); assert.deepEqual(x.parts(t('23:00')), [['WORK', 240], ['LEAVE', 240]]);
  // Less than half of those hours is still a half day.
  x = await half('SECOND', '10:00'); await x.go('11:30', FAR); await x.svc.autoClose(t('18:15')); assert.equal(x.S.r.status, 'HALF_DAY');

  // Checked out by button during the shift, then back: check in again (fingerprint), not extra hours. An older app that
  // sends "additional hours" gets the same. The hour out is not work. After the shift end it is additional time.
  const at2 = async (m: any, hm: string, type: string, more: any = {}) => { const R = Date.now; Date.now = () => +t(hm) + 1000; try { return await m.svc.punch('e1', { type, method: 'biometric', at: t(hm), ...IN, ...more }); } finally { Date.now = R; } };
  for (const type of ['CHECK_IN', 'EXTRA_IN']) {
    x = setup(); await at2(x, '13:00', 'CHECK_OUT'); assert.equal(+x.S.r.checkOut, +t('13:00'));
    await assert.rejects(at2(x, '14:00', type, { method: undefined }), /Confirm with fingerprint/);
    const again: any = await at2(x, '14:00', type); assert.equal(again.again, true); assert.equal(x.S.r.checkOut, null); assert.equal(x.S.r.status, 'WORKING'); assert.equal(+x.S.r.checkIn, +t('10:00'));
    assert.ok(!x.S.r.events.some((v: any) => v.type === 'EXTRA_IN'));
    await at2(x, '18:00', 'CHECK_OUT'); assert.equal(x.S.r.workMinutes, 420);
    assert.deepEqual(await x.sessions(t('20:00')), [['NORMAL', 180, 'CLOSED'], ['NORMAL', 240, 'CLOSED']]);
    await at2(x, '19:00', 'EXTRA_IN'); await at2(x, '20:00', 'EXTRA_OUT'); assert.equal(x.S.r.workMinutes, 480); assert.equal(x.S.r.status, 'PRESENT'); // the evening hour fills the day
  }
  await assert.rejects(at2(x, '20:30', 'CHECK_IN'), /Already checked in/);
  // At most two check-ins a day: the third is refused by button, and an automatic return is not counted but shown to the admin.
  x = setup({ settings: { maxCheckInsPerDay: 2 } }); await x.go('11:00', FAR); assert.equal(await x.go('12:00', IN), 'break_end');
  await x.go('13:00', FAR); assert.equal(await x.go('13:05', IN), 'break_end'); // a short step out is no new check-in
  await x.go('14:00', FAR); assert.equal(await x.go('15:00', IN), 'limit'); assert.deepEqual(kinds(x), ['CHECKIN_LIMIT']);
  x = setup({ settings: { maxCheckInsPerDay: 1 } }); await at2(x, '13:00', 'CHECK_OUT'); await assert.rejects(at2(x, '14:00', 'CHECK_IN'), /1 time a day/);
  assert.equal(await x.go('13:10', FAR), 'none'); assert.equal(await x.go('19:00', IN), 'extra_start'); // after the shift: additional time, no limit

  // Joining date tomorrow: not absent in the evening. Joined: absent as usual.
  for (const [joined, rec] of [[t('12:00', 1), false], [t('12:00'), true]] as [Date, boolean][]) {
    x = setup({ rec: null }); const pr = (x.svc as any).prisma, emp = { ...(await pr.employee.findUnique()), joinedAt: joined }, made: any[] = [], R = Date;
    pr.employee.findMany = async () => [emp]; pr.attendanceRecord.create = async ({ data }: any) => made.push(data); (x.svc as any).leave.absenceDeduct = async () => 'LOP'; (x.svc as any).autoClose = (x.svc as any).locationGaps = async () => 0;
    (global as any).Date = class extends R { constructor(...a: any[]) { a.length ? super(...(a as [any])) : super(+t('19:30')); } static now() { return +t('19:30'); } };
    try { await x.svc.sweep(); } finally { (global as any).Date = R; }
    assert.equal(made.length, rec ? 1 : 0);
  }
  // 20: night shift 22:00-06:00. After midnight it is still the same day; leaving at 06:10 closes it.
  const night = { startTime: '22:00', endTime: '06:00' };
  assert.equal(workDay(t('02:00', 1), 'Asia/Kolkata', night).date, DAY); assert.equal(workDay(t('21:00', 1), 'Asia/Kolkata', night).date, t('21:00', 1).toISOString().slice(0, 10)); assert.equal(workDay(t('02:00'), 'Asia/Kolkata', SHIFT).date, DAY);
  x = setup({ shift: night, rec: { checkIn: t('22:00'), events: [{ type: 'CHECK_IN', at: t('22:00'), source: 'app' }] } });
  if (+t('06:10', 1) < Date.now()) {
    assert.equal(await x.go(t('02:00', 1), FAR), 'break_start'); assert.equal(await x.go(t('02:30', 1), IN), 'break_end');
    assert.equal(await x.go(t('06:10', 1), FAR), 'checked_out'); assert.equal(x.S.r.workMinutes, 460); assert.equal(+x.S.r.date, +new Date(DAY + 'T00:00:00Z'));
  }

  // Time beyond 8 h waits for approval; a few minutes do not; more work after the decision asks again; before the start date nothing changes.
  const rules = resolveRules(SHIFT as any, {}, null).rules, o = (work: number, more: any = {}) => { const r = overtimeOf({ date: new Date('2026-12-21T00:00:00Z'), checkOut: new Date(), workMinutes: work, ...more }, rules); return [r.minutes, r.counted, r.status]; };
  assert.deepEqual(o(480), [0, 0, null]); assert.deepEqual(o(490), [10, 10, null]); assert.deepEqual(o(540), [60, 0, 'PENDING']);
  assert.deepEqual(o(540, { overtimeStatus: 'APPROVED', overtimeDecidedMin: 60 }), [60, 60, 'APPROVED']); assert.deepEqual(o(540, { overtimeStatus: 'REJECTED', overtimeDecidedMin: 60 }), [60, 0, 'REJECTED']);
  assert.deepEqual(o(600, { overtimeStatus: 'APPROVED', overtimeDecidedMin: 60 }), [120, 0, 'PENDING']);
  assert.deepEqual(o(540, { date: new Date('2026-12-17T00:00:00Z') }), [60, 60, null]);

  // Settings: shift over office over default; nonsense ignored, limits kept.
  assert.deepEqual(cleanDetection({ exitConfirmMinutes: '99', maxAccuracyM: '', autoExit: 'x', junk: 1 }), { exitConfirmMinutes: 30 });
  assert.equal(resolveDetection({ exitConfirmMinutes: 5 }, { exitConfirmMinutes: 8 }).exitConfirmMinutes, 8); assert.equal(resolveDetection({ exitConfirmMinutes: 5 }).exitConfirmMinutes, 5);
  assert.equal(confidenceOf({ inside: true, outM: 0, accuracyM: 10, onWifi: false }), 'HIGH'); assert.equal(confidenceOf({ inside: false, outM: 60, accuracyM: 90, onWifi: false }), 'LOW');
  console.log('smart attendance: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
