// Run: npx ts-node test/visit-extra.spec.ts
import 'reflect-metadata';
import * as assert from 'assert';
import { AttendanceService } from '../src/attendance/attendance.service';
import { VisitsController } from '../src/visits/visits.controller';

const DAY = new Date(Date.now() + 330 * 6e4 - 864e5).toISOString().slice(0, 10); // yesterday, office time
const t = (hm: string) => new Date(`${DAY}T${hm}:00+05:30`);
const IN = { latitude: 17.4, longitude: 78.4 }, OUT = { latitude: 17.41, longitude: 78.4 };
const shift = { startTime: '10:00', endTime: '18:00', graceMinutes: 10, breakMinutes: 60, breakPaid: true, maxExitMinutes: 30, maxExitsPerDay: null, exitDelayMinutes: 15, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540, weeklyOffDays: [] };
const emp: any = { kind: 'employee', id: 'e1' }, admin: any = { kind: 'admin', id: 'a1', role: 'SUPER_ADMIN' };

function setup(visits: [string, string, string][]) {
  const date = new Date(DAY + 'T00:00:00Z');
  const r: any = { id: 'r1', employeeId: 'e1', date, status: 'WORKING', statusOverride: null, checkIn: t('10:00'), checkOut: null, lateMinutes: 0, wfh: false, verifyStatus: 'VERIFIED', events: [{ type: 'CHECK_IN', at: t('10:00'), source: 'app' }] };
  const vs: any[] = visits.map(([from, to, status], i) => ({ id: 'v' + i, employeeId: 'e1', date, fromAt: t(from), toAt: t(to), client: 'Client', status, extraStatus: null, extraTo: null, plannedTo: null }));
  const pres: any = { zoneInside: true, zoneAt: t('10:00') }, sent: string[] = [];
  const office = { id: 'o1', name: 'Office', timezone: 'Asia/Kolkata', geofence: { ...IN, radiusM: 100 } };
  const e = { id: 'e1', name: 'A', employeeCode: 'E1', officeId: 'o1', office, shift, attendanceRules: null };
  const none = { findMany: async () => [], findFirst: async () => null, findUnique: async () => null, count: async () => 0 };
  const sort = () => r.events.sort((a: any, b: any) => +a.at - +b.at);
  const is = (v: any, w: any) => (w === undefined ? true : w?.in ? w.in.includes(v) : w?.not !== undefined ? v !== w.not : w?.lt || w?.gt || w?.lte || w?.gte ? (!w.lt || v < w.lt) && (!w.gt || v > w.gt) && (!w.lte || v <= w.lte) && (!w.gte || v >= w.gte) : +v === +w || v === w);
  const match = (where: any) => vs.filter(v => ['id', 'status', 'extraStatus', 'fromAt', 'toAt'].every(k => is(v[k], where[k])));
  const prisma: any = {
    employee: { findUnique: async () => e, findFirst: async () => e, findUniqueOrThrow: async () => e },
    setting: { findMany: async () => [], findUnique: async () => null },
    attendanceAdjustment: none, officeWifi: none, leaveRequest: none, holiday: none, auditLog: { create: async () => ({}) }, deviceRegistration: { count: async () => 1 },
    clientVisit: { findMany: async ({ where }: any) => match(where), findFirst: async ({ where }: any) => (match(where)[0] ? { ...match(where)[0], employee: e } : null), findUnique: async ({ where }: any) => ({ ...match(where)[0] }), update: async ({ where, data }: any) => ({ ...Object.assign(match(where)[0], data) }), updateMany: async ({ where, data }: any) => { const m = match(where); m.forEach(v => Object.assign(v, data)); return { count: m.length }; } },
    presence: { findUnique: async () => ({ ...pres }), updateMany: async ({ data }: any) => Object.assign(pres, data) },
    attendanceEvent: { findUnique: async () => null, findFirst: async ({ where }: any) => [...sort()].reverse().find((x: any) => where.type?.in?.includes(x.type)) ?? null, findMany: async () => sort(), create: async ({ data }: any) => (r.events.push({ id: 'x' + r.events.length, ...data }), data) },
    attendanceRecord: {
      findMany: async ({ include }: any) => (r.checkOut ? [] : [{ ...r, employee: e, events: [...sort()].reverse().filter((x: any) => !include.events.where || include.events.where.type.in.includes(x.type)) }]),
      findUnique: async () => (sort(), { ...r, events: [...r.events] }), findUniqueOrThrow: async () => (sort(), r), update: async ({ data }: any) => Object.assign(r, data) },
  };
  const notify: any = { emitAdmins() {}, toEmployee: async (_: string, type: string) => { sent.push(type); }, toAdmins: async (type: string) => { sent.push('admin:' + type); } };
  const svc = new AttendanceService(prisma, notify, { setting: async (_: string, d: any) => d } as any);
  const go = async (hm: string, p: typeof IN) => { const real = Date.now; Date.now = () => +t(hm) + 1000; try { return (await svc.zone('e1', { at: t(hm), ...p, offline: true } as any)).action; } finally { Date.now = real; } }; // the same at any hour of the day
  return { r, vs, svc, go, sent, api: new VisitsController(prisma, notify, svc) };
}

(async () => {
  // Visit 2-4 pm approved, really ended at 6 pm, did not come back.
  let x = setup([['14:00', '16:00', 'APPROVED']]);
  await x.go('14:00', OUT);
  assert.equal(await x.svc.endVisits(t('16:10')), 0); // a little time to get back
  assert.equal(await x.svc.endVisits(t('16:15')), 1);
  assert.equal(+x.r.checkOut, +t('16:00')); assert.equal(x.r.workMinutes, 360); assert.ok(x.sent.includes('visit_end'));
  // Asks for 2 more hours; nothing counts until the admin accepts.
  await assert.rejects(x.api.requestExtra(emp, 'v0', { to: '15:30' }), /after the approved end/);
  await assert.rejects(x.api.requestExtra(emp, 'v0', { to: '' }), /Choose the time/);
  await x.api.requestExtra(emp, 'v0', { to: '18:00', reason: 'Meeting went on' });
  assert.ok(x.sent.includes('admin:visit_extra_request')); assert.equal(x.r.workMinutes, 360);
  await assert.rejects(x.api.requestExtra(emp, 'v0', { to: '19:00' }), /already waiting/);
  await x.api.decideExtra(admin, 'v0', { status: 'APPROVED' });
  assert.equal(x.r.workMinutes, 480); assert.equal(x.r.status, 'PRESENT'); assert.equal(x.r.lateMinutes, 0);
  assert.equal(+x.vs[0].toAt, +t('18:00')); assert.equal(+x.vs[0].plannedTo, +t('16:00'));
  await assert.rejects(x.api.decideExtra(admin, 'v0', { status: 'REJECTED' }), /already decided/);

  // Rejected: the day stays as it was, and they may ask again. A waiting request can be cancelled.
  x = setup([['14:00', '16:00', 'APPROVED']]); await x.go('14:00', OUT); await x.svc.endVisits(t('16:20'));
  await x.api.requestExtra(emp, 'v0', { to: '18:00' }); await x.api.decideExtra(admin, 'v0', { status: 'REJECTED', note: 'no' });
  assert.equal(x.r.workMinutes, 360); assert.equal(+x.vs[0].toAt, +t('16:00'));
  await x.api.requestExtra(emp, 'v0', { to: '17:00' }); await x.api.cancelExtra(emp, 'v0'); assert.equal(x.vs[0].extraStatus, null);
  await assert.rejects(x.api.cancelExtra(emp, 'v0'));

  // Came back at 5 pm after being checked out at 4: checked in again; 4-5 counts only once accepted.
  x = setup([['14:00', '16:00', 'APPROVED']]); await x.go('14:00', OUT); await x.svc.endVisits(t('16:20'));
  assert.equal(await x.go('17:00', IN), 'break_end'); assert.equal(x.r.checkOut, null);
  assert.equal(await x.go('18:00', OUT), 'checked_out'); assert.equal(x.r.workMinutes, 420);
  await x.api.requestExtra(emp, 'v0', { to: '17:00' }); await x.api.decideExtra(admin, 'v0', { status: 'APPROVED' });
  assert.equal(x.r.workMinutes, 480); assert.equal(+x.r.checkOut, +t('18:00'));
  // Back in time: no check-out.
  x = setup([['14:00', '16:00', 'APPROVED']]); await x.go('14:00', OUT); await x.go('16:05', IN);
  assert.equal(await x.svc.endVisits(t('17:00')), 0);

  // Asked for more time while still there: waits for that end. Past the shift end it counts too.
  x = setup([['14:00', '16:00', 'APPROVED']]); await x.go('14:00', OUT);
  await x.api.requestExtra(emp, 'v0', { to: '19:30' }); assert.equal(await x.svc.endVisits(t('17:00')), 0);
  await x.api.decideExtra(admin, 'v0', { status: 'APPROVED' });
  assert.equal(await x.svc.autoClose(t('18:15')), 0); // still at the client at the shift end
  assert.equal(await x.svc.autoClose(t('19:45')), 1);
  assert.equal(+x.r.checkOut, +t('19:30')); assert.equal(x.r.workMinutes, 570);

  // Back in the office for extra hours before the accepted end: nothing counts twice.
  x = setup([['14:00', '16:00', 'APPROVED']]); await x.go('14:00', OUT); await x.svc.endVisits(t('16:20'));
  await x.go('18:30', IN); await x.go('19:30', OUT); assert.equal(x.r.workMinutes, 420);
  await x.api.requestExtra(emp, 'v0', { to: '19:00' }); await x.api.decideExtra(admin, 'v0', { status: 'APPROVED' });
  assert.equal(x.r.workMinutes, 570); // 10:00-18:30 + 18:30-19:30

  // Two visits without coming back: the day waits for the last one; the time between is not work.
  x = setup([['11:00', '12:00', 'APPROVED'], ['15:00', '16:00', 'APPROVED']]); await x.go('11:00', OUT);
  assert.equal(await x.svc.endVisits(t('13:00')), 0); assert.equal(await x.svc.endVisits(t('16:15')), 1); assert.equal(x.r.workMinutes, 180);
  // Not into another visit; not for a visit that is not approved.
  await assert.rejects(x.api.requestExtra(emp, 'v0', { to: '15:30' }), /another visit/);
  x = setup([['14:00', '16:00', 'PENDING']]); await assert.rejects(x.api.requestExtra(emp, 'v0', { to: '18:00' }), /approved visit only/);
  // Visit approved only after the day was closed: its hours count.
  await x.go('14:00', OUT); await x.svc.autoClose(t('18:15')); assert.equal(+x.r.checkOut, +t('14:00')); assert.equal(x.r.workMinutes, 240);
  await x.api.decide(admin, 'v0', { status: 'APPROVED' }); assert.equal(x.r.workMinutes, 360);
  // Ordinary exit without a visit: not touched by this.
  x = setup([]); await x.go('14:00', OUT); assert.equal(await x.svc.endVisits(t('17:00')), 0);
  console.log('visit extra time: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
