// Run: npx ts-node test/zone-return.spec.ts
import 'reflect-metadata';
import * as assert from 'assert';
import { AttendanceService } from '../src/attendance/attendance.service';

// A real past day within the offline limit, at office-local times.
const DAY = new Date(Date.now() + 330 * 6e4 - 864e5).toISOString().slice(0, 10);
const t = (hm: string) => new Date(`${DAY}T${hm}:00+05:30`);
const IN = { latitude: 17.4, longitude: 78.4 }, OUT = { latitude: 17.41, longitude: 78.4 }; // ~1.1 km away
const shift = { startTime: '10:00', endTime: '18:00', graceMinutes: 10, breakMinutes: 60, breakPaid: true, maxExitMinutes: 30, maxExitsPerDay: null, exitDelayMinutes: 15, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540, weeklyOffDays: [] };

/** The real service with one verified check-in at 10:00 and a small in-memory database. */
function setup(rec: any = {}) {
  const r: any = { id: 'r1', employeeId: 'e1', date: new Date(DAY + 'T00:00:00Z'), status: 'WORKING', statusOverride: null, checkIn: t('10:00'), checkOut: null, lateMinutes: 0, leaveDeduct: null, verifyStatus: 'VERIFIED', events: [{ type: 'CHECK_IN', at: t('10:00'), source: 'app' }], ...rec };
  const pres: any = { zoneInside: true, zoneAt: t('10:00') };
  const office = { id: 'o1', name: 'Office', timezone: 'Asia/Kolkata', geofence: { ...IN, radiusM: 100 } };
  const none = { findMany: async () => [], findFirst: async () => null, count: async () => 0 };
  const sort = () => r.events.sort((a: any, b: any) => +a.at - +b.at);
  const prisma: any = {
    employee: { findUnique: async () => ({ id: 'e1', name: 'A', employeeCode: 'E1', officeId: 'o1', office, shift, attendanceRules: null }) },
    setting: { findMany: async () => [], findUnique: async () => null },
    attendanceAdjustment: none, clientVisit: none, officeWifi: none, leaveRequest: none, holiday: { findUnique: async () => null },
    presence: { findUnique: async () => ({ ...pres }), updateMany: async ({ data }: any) => Object.assign(pres, data), upsert: async () => pres },
    attendanceEvent: { findUnique: async () => null, findFirst: async ({ where }: any) => [...sort()].reverse().find((e: any) => where.type?.in?.includes(e.type)) ?? null, findMany: async () => sort(), create: async ({ data }: any) => (r.events.push({ id: 'x' + r.events.length, ...data }), data) },
    attendanceRecord: { findUnique: async () => (sort(), { ...r, events: [...r.events] }), findUniqueOrThrow: async () => (sort(), r), update: async ({ data }: any) => Object.assign(r, data) },
  };
  const svc = new AttendanceService(prisma, { emitAdmins() {}, toEmployee: async () => {}, toAdmins: async () => {} } as any, { setting: async (k: string, d: any) => (k === 'shortDayLateFrom' ? '2999-01-01' : d) } as any); // the day itself, before midnight
  const go = async (hm: string, p: typeof IN) => { const real = Date.now; Date.now = () => +t(hm) + 1000; try { return (await svc.zone('e1', { at: t(hm), ...p, offline: true } as any)).action; } finally { Date.now = real; } };
  const checkOut = async (hm: string) => { r.events.push({ type: 'CHECK_OUT', at: t(hm), source: 'app' }); await svc.finalize('r1', t(hm)); };
  return { r, go, checkOut };
}

(async () => {
  // Verified once in the morning; out 13:00-14:00 and 16:00-16:30, left after the shift: everything automatic.
  let x = setup();
  assert.equal(await x.go('13:00', OUT), 'break_start'); assert.equal(await x.go('14:00', IN), 'break_end');
  assert.equal(await x.go('16:00', OUT), 'break_start'); assert.equal(await x.go('16:30', IN), 'break_end');
  assert.equal(await x.go('18:10', OUT), 'checked_out');
  assert.equal(x.r.workMinutes, 490 - 90);
  // Back in the evening: counted again, twice; leaving ends it each time.
  assert.equal(await x.go('18:40', IN), 'extra_start'); assert.equal(await x.go('19:10', OUT), 'extra_end');
  assert.equal(await x.go('19:20', IN), 'extra_start'); assert.equal(await x.go('19:40', OUT), 'extra_end');
  assert.equal(x.r.extraMinutes, 50);

  // Pressed Check out at 13:00, went out, back at 14:00: checked in again, the hour out is not work.
  x = setup(); await x.checkOut('13:00');
  assert.equal(await x.go('13:01', IN), 'none');       // still at the desk: stays checked out
  assert.equal(await x.go('13:10', OUT), 'none');
  assert.equal(await x.go('14:00', IN), 'break_end');
  assert.equal(x.r.checkOut, null); assert.equal(x.r.status, 'WORKING');
  assert.equal(await x.go('18:00', OUT), 'checked_out');
  assert.equal(x.r.workMinutes, 420); assert.equal(x.r.checkIn.getTime(), t('10:00').getTime());
  // The same twice in one day.
  x = setup(); await x.checkOut('12:00'); await x.go('12:05', OUT); await x.go('12:30', IN);
  await x.checkOut('15:00'); await x.go('15:05', OUT); assert.equal(await x.go('15:30', IN), 'break_end');
  assert.equal(await x.go('18:00', OUT), 'checked_out'); assert.equal(x.r.workMinutes, 420);

  // A status set by the admin stays.
  x = setup({ statusOverride: 'PRESENT' }); await x.checkOut('13:00'); await x.go('13:10', OUT); await x.go('14:00', IN);
  assert.equal(x.r.status, 'PRESENT');

  // After the end time (20:00) no new extra hours start, except for someone making up late time.
  x = setup(); await x.checkOut('18:00'); await x.go('18:10', OUT); assert.equal(await x.go('20:30', IN), 'none');
  x = setup({ lateMinutes: 60 }); await x.checkOut('18:00'); await x.go('18:10', OUT); assert.equal(await x.go('20:30', IN), 'extra_start');
  console.log('zone return: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
