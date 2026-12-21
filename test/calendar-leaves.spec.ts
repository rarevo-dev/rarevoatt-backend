// Run: npx ts-node test/calendar-leaves.spec.ts
import 'reflect-metadata';
import * as assert from 'assert';
import { AttendanceController, calendarFor } from '../src/attendance/attendance.controller';

const D = (d: string) => new Date(d + 'T00:00:00Z');
const req = (from: string, to: string, dates: string[] = [], kind = 'LEAVE') => ({ id: from, kind, dates: dates.map(D), fromDate: D(from), toDate: D(to) });

/** Days that show as leave, worked out the way the admin panel and the mobile app do (fromDate–toDate). */
async function shown(month: string, leaves: any[]) {
  const none = { findMany: async () => [] };
  const prisma: any = { employee: { findUnique: async () => null }, setting: none, attendanceRecord: none, holiday: none, companyEvent: none, attendanceException: none, leaveRequest: { findMany: async () => leaves } };
  const res = JSON.parse(JSON.stringify(await calendarFor(prisma, 'e1', month)));
  const out: number[] = [];
  for (let n = 1; n <= 31; n++) {
    const k = `${month}-${String(n).padStart(2, '0')}`;
    if (res.leaves.some((l: any) => l.fromDate.slice(0, 10) <= k && l.toDate.slice(0, 10) >= k)) out.push(n);
  }
  return out;
}

(async () => {
  // Separate dates: only those days, not the days between.
  assert.deepEqual(await shown('2026-12', [req('2026-12-19', '2026-12-29', ['2026-12-19', '2026-12-23', '2026-12-29'])]), [19, 23, 29]);
  // Days chosen in a row, and an older from–to request without a date list: every day.
  assert.deepEqual(await shown('2026-12', [req('2026-12-21', '2026-12-23', ['2026-12-21', '2026-12-22', '2026-12-23'])]), [21, 22, 23]);
  assert.deepEqual(await shown('2026-12', [req('2026-12-21', '2026-12-23')]), [21, 22, 23]);
  // Over two months: each month shows its own days.
  const two = [req('2026-12-30', '2027-01-05', ['2026-12-30', '2027-01-05'])];
  assert.deepEqual(await shown('2026-12', two), [30]);
  assert.deepEqual(await shown('2027-01', two), [5]);
  // Work from home on a day between two leave days.
  assert.deepEqual(await shown('2026-12', [req('2026-12-19', '2026-12-29', ['2026-12-19', '2026-12-29']), req('2026-12-23', '2026-12-23', ['2026-12-23'], 'WFH')]), [19, 23, 29]);
  // Month table of all employees: the same chosen days, per employee.
  const db: any = { setting: { findMany: async () => [] }, attendanceException: { findMany: async () => [] }, holiday: { findMany: async () => [] }, employee: { findMany: async () => ['e1', 'e2'].map(id => ({ id, name: id, joinedAt: new Date('2026-12-01'), records: id === 'e2' ? [{ status: 'LATE', checkIn: new Date(), checkOut: new Date(), workMinutes: 452, lateMinutes: 42 }] : [] })) }, leaveRequest: { findMany: async () => [{ ...req('2026-12-19', '2026-12-29', ['2026-12-19', '2026-12-23', '2026-12-29']), employeeId: 'e1' }] } };
  const grid = await new AttendanceController(null as any, db).range({ kind: 'admin' } as any, '2026-12-01', '2026-12-31');
  assert.deepEqual(grid.employees.map(e => e.leaveDates), [['2026-12-19', '2026-12-23', '2026-12-29'], []]);
  assert.equal(grid.employees[1].records[0].lateRemaining, 28); // late 42 min, 14 of them made up
  console.log('calendar leaves: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
