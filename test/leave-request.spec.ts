// Run: npx ts-node test/leave-request.spec.ts  (one request with different parts per date)
import { leaveTime } from '../src/attendance/rules';
import 'reflect-metadata';
import * as assert from 'assert';
import { LeaveController } from '../src/leave/leave.controller';
import { LeaveService } from '../src/leave/leave.service';

const day = (s: string) => new Date(s + 'T00:00:00Z'), me: any = { kind: 'employee', id: 'e1' }, boss: any = { kind: 'admin', id: 'a1', role: 'SUPER_ADMIN', officeIds: null };
function setup() {
  const rows: any[] = [], applied: string[] = [], told: string[] = [], toEmp: string[] = [];
  const shift = { startTime: '10:00', endTime: '18:00', minWorkMinutes: 480, weeklyOffDays: [0] }, emp = { id: 'e1', name: 'A', employeeCode: 'E1', shift, leavePolicy: null, leavePolicyRef: { id: 'p', name: 'P', yearly: 14, monthly: null, monthlyLimit: null, carryForward: true }, attendanceRules: null };
  const hit = (w: any) => rows.filter(r => (!w.id || (w.id.in ? w.id.in.includes(r.id) : w.id.notIn ? !w.id.notIn.includes(r.id) : r.id === w.id)) && (!w.status || (w.status.in ? w.status.in.includes(r.status) : r.status === w.status)) && (!w.groupId || r.groupId === w.groupId) && (!w.toDate || (r.toDate >= w.toDate.gte && r.fromDate <= w.fromDate.lte)) && (!w.OR || r.dates.some((d: Date) => w.OR[0].dates.hasSome.some((x: Date) => +x === +d))));
  const db: any = {
    employee: { findUnique: async () => emp, findFirst: async () => emp }, holiday: { findMany: async () => [] }, setting: { findUnique: async () => null, findMany: async () => [] },
    leaveType: { findUnique: async () => ({ id: 't', name: 'Casual' }) }, leaveAdjustment: { findMany: async () => [] }, attendanceRecord: { findMany: async () => [], updateMany: async () => ({}) }, auditLog: { create: async () => ({}) },
    leaveRequest: {
      findMany: async ({ where }: any) => hit(where), findFirst: async ({ where }: any) => hit(where)[0] ?? null, findUnique: async ({ where }: any) => { const r = hit(where)[0]; return r ? { ...r, employee: emp, leaveType: { name: 'Casual' } } : null; },
      create: async ({ data }: any) => { const r = { id: 'l' + rows.length, status: 'PENDING', ...data }; rows.push(r); return { ...r, employee: emp, leaveType: { name: 'Casual' } }; },
      update: async ({ where, data }: any) => Object.assign(hit(where)[0], data), deleteMany: async ({ where }: any) => { const h = hit(where); for (const r of h) rows.splice(rows.indexOf(r), 1); return { count: h.length }; },
    },
  };
  db.$transaction = (f: any) => f(db); db.attendanceRecord.findUnique = async () => null;
  const notify: any = { toAdmins: async (_: string, __: string, body: string) => told.push(body), toEmployee: async (_: string, __: string, title: string, body: string) => toEmp.push(title + ': ' + body) };
  const ctl = new LeaveController(db, notify, new LeaveService(db), { applyLeave: async (_: string, d: Date) => applied.push(d.toISOString().slice(0, 10)) } as any);
  return { rows, applied, told, toEmp, ctl };
}
const ask = (parts: Record<string, string>, more: any = {}) => ({ kind: 'LEAVE', leaveTypeId: 't', dates: Object.keys(parts), parts, acceptLop: true, ...more });

assert.deepEqual([leaveTime({}, { startTime: '10:00', endTime: '18:00', minWorkMinutes: 480 }), leaveTime({ half: 'SECOND' }, { startTime: '10:00', endTime: '18:00' }), leaveTime({ half: 'FIRST' }, { startTime: '22:00', endTime: '06:00' }), leaveTime({ half: 'HOURS', leaveFrom: '10:00', leaveTo: '12:30' }, { startTime: '10:00', endTime: '18:00' })],
  [{ from: '10:00', to: '18:00', minutes: 480 }, { from: '14:00', to: '18:00', minutes: 240 }, { from: '22:00', to: '02:00', minutes: 240 }, { from: '10:00', to: '12:30', minutes: 150 }]);

(async () => {
  let x = setup();
  // Full day, morning, evening and two hours in one request: 1 + 0.5 + 0.5 + 0.25 days, with 1.17 paid in December.
  const parts = { '2026-12-21': 'FULL', '2026-12-22': 'FIRST', '2026-12-23': 'SECOND', '2026-12-24': '10:00-12:00' };
  const p: any = await x.ctl.preview(me, ask(parts) as any); assert.deepEqual([p.days, p.paid, p.lop], [2.25, 1, 1.25]);
  await assert.rejects(x.ctl.request(me, ask(parts, { acceptLop: false }) as any), /1.25 of these days would be loss of pay/); assert.equal(x.rows.length, 0);
  await x.ctl.request(me, ask(parts) as any);
  assert.deepEqual(x.rows.map(r => [r.half, r.leaveFrom, r.leaveTo, r.weight, r.paidDays, r.lopDays]), [[null, null, null, null, 1, 0], ['FIRST', null, null, 0.5, 0, 0.5], ['SECOND', null, null, 0.5, 0, 0.5], ['HOURS', '10:00', '12:00', 0.25, 0, 0.25]]);
  assert.equal(new Set(x.rows.map(r => r.groupId)).size, 1); assert.ok(x.rows[0].groupId); assert.equal(x.told.length, 1); assert.match(x.told[0], /2026-12-22 \(morning\).*2026-12-24 \(10:00-12:00\)/);
  // The admin answers once for all of them; the days are worked out again.
  await x.ctl.decide(boss, 'l1', { status: 'APPROVED' }); assert.ok(x.rows.every(r => r.status === 'APPROVED')); assert.deepEqual(x.applied.sort(), Object.keys(parts));
  await assert.rejects(x.ctl.decide(boss, 'l2', { status: 'REJECTED' }), /already decided/);
  await assert.rejects(x.ctl.request(me, ask({ '2026-12-22': 'SECOND' }) as any), /already have/);

  // Cancelling one waiting row takes the whole request back.
  x = setup(); await x.ctl.request(me, ask({ '2026-12-21': 'FIRST', '2026-12-22': 'FULL' }) as any); assert.equal(x.rows.length, 2); await x.ctl.cancel(me, 'l0'); assert.equal(x.rows.length, 0);
  // Same part on every date = one row. The older app's single "half" still works. All hours of the shift = a full day.
  x = setup(); await x.ctl.request(me, { kind: 'LEAVE', leaveTypeId: 't', dates: ['2026-12-21', '2026-12-22'], half: 'FIRST', acceptLop: true } as any); assert.deepEqual([x.rows.length, x.rows[0].half, x.rows[0].groupId, x.rows[0].paidDays], [1, 'FIRST', null, 1]);
  x = setup(); await x.ctl.request(me, ask({ '2026-12-21': '10:00-18:00' }) as any); assert.equal(x.rows[0].half, null);
  // Not possible: hours outside the shift, backwards, or nonsense. Work from home is always full days.
  for (const [v, why] of [['08:00-11:00', /inside your shift/], ['14:00-12:00', /end after/], ['lunch', /Choose full day/]] as [string, RegExp][]) await assert.rejects(setup().ctl.request(me, ask({ '2026-12-21': v }) as any), why);
  x = setup(); await x.ctl.request(me, ask({ '2026-12-21': 'FIRST' }, { kind: 'WFH', reason: 'Plumber' }) as any); assert.equal(x.rows[0].half, null);
  assert.equal(+x.rows[0].dates[0], +day('2026-12-21'));

  // Changing a request. The employee turns a full day into a morning and adds a date: one request, still waiting.
  x = setup(); await x.ctl.request(me, ask({ '2026-12-21': 'FULL' }, { reason: 'Exam' }) as any); const id = x.rows[0].id;
  const pv: any = await x.ctl.preview(me, { ...ask({ '2026-12-21': 'FULL' }), id } as any); assert.deepEqual([pv.paid, pv.lop], [1, 0]);
  await x.ctl.edit(me, id, ask({ '2026-12-21': 'FIRST', '2026-12-22': '10:00-12:00' }) as any);
  assert.deepEqual(x.rows.map(r => [r.half, r.status, r.reason, r.changedBy, r.changedFrom]), [['FIRST', 'PENDING', 'Exam', 'employee', '21 Dec'], ['HOURS', 'PENDING', 'Exam', 'employee', '21 Dec']]); assert.equal(x.rows[0].id, id); assert.match(x.told[1], /changed a waiting Casual request from 21 Dec to 2026-12-21 \(morning\)/);
  // The admin sets half days on a waiting request, approves it, then changes the approved one: balance worked out again, the employee is told.
  x = setup(); await x.ctl.request(me, ask({ '2026-12-21': 'FULL', '2026-12-22': 'FULL' }) as any); assert.deepEqual([x.rows[0].paidDays, x.rows[0].lopDays], [1, 1]);
  await x.ctl.adminEdit(boss, 'l0', { ...ask({ '2026-12-21': 'FIRST', '2026-12-22': 'FIRST' }), note: 'Half days as you wrote' } as any); assert.deepEqual([x.rows.length, x.rows[0].status, x.rows[0].half, x.rows[0].paidDays, x.rows[0].lopDays, x.rows[0].adminNote], [1, 'PENDING', 'FIRST', 1, 0, 'Half days as you wrote']); assert.match(x.toEmp[0], /changed by your admin: It was 21 Dec, 22 Dec\. Now: 2026-12-21 \(morning\).*still waiting/);
  await x.ctl.decide(boss, 'l0', { status: 'APPROVED' }); x.applied.length = 0;
  await x.ctl.adminEdit(boss, 'l0', ask({ '2026-12-23': 'FULL' }) as any); assert.deepEqual([x.rows[0].status, x.rows[0].half, x.rows[0].paidDays, x.rows[0].changedFrom], ['APPROVED', null, 1, '21 Dec (morning), 22 Dec (morning)']); assert.deepEqual(x.applied, ['2026-12-21', '2026-12-22', '2026-12-23']);
  // An approved leave that has not started: the employee's change needs approval again. Started, rejected or someone else's: not possible.
  x.rows[0].dates = [new Date(Date.UTC(2099, 0, 5))]; await x.ctl.edit(me, 'l0', ask({ '2026-12-24': 'SECOND' }) as any); assert.deepEqual([x.rows[0].status, x.rows[0].decidedBy], ['PENDING', undefined]);
  x.rows[0].status = 'APPROVED'; x.rows[0].dates = [day('2026-12-01')]; await assert.rejects(x.ctl.edit(me, 'l0', ask({ '2026-12-24': 'FULL' }) as any), /has started/);
  x.rows[0].status = 'REJECTED'; await assert.rejects(x.ctl.edit(me, 'l0', ask({ '2026-12-24': 'FULL' }) as any), /was rejected/); await assert.rejects(x.ctl.adminEdit(boss, 'l0', ask({ '2026-12-24': 'FULL' }) as any), /Only waiting or approved/);
  // Not onto a day of another request.
  x = setup(); await x.ctl.request(me, ask({ '2026-12-21': 'FULL' }) as any); await x.ctl.request(me, ask({ '2026-12-22': 'FULL' }) as any); await assert.rejects(x.ctl.edit(me, x.rows[0].id, ask({ '2026-12-22': 'FULL' }) as any), /already have/);
  console.log('leave request: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
