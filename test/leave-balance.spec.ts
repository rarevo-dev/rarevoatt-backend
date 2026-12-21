// Run: npx ts-node test/leave-balance.spec.ts
import * as assert from 'assert';
import { LeaveService, computeMonths as raw, displayMonths, yearTotals, DEFAULT_POLICY, cleanPolicy } from '../src/leave/leave.service';

const computeMonths = (...a: Parameters<typeof raw>) => raw(...a);
const D = (x: ReturnType<typeof raw>) => displayMonths(x);
const used = (o: Record<number, number>) => { const a = Array(13).fill(0); for (const [m, n] of Object.entries(o)) a[+m] = n; return a; };

// 14 a year, divided automatically: 1.17 a month, exactly 14 over the year.
let m = computeMonths(DEFAULT_POLICY, 1, used({}));
assert.equal(D(m)[0].accrued, 1.17);
assert.equal(yearTotals(m, 12).entitled, 14);
assert.equal(D(m)[11].carriedOut, 14);

// Use 1 in Jan, 2 in Mar: carry forward keeps the rest.
m = computeMonths(DEFAULT_POLICY, 1, used({ 1: 1, 3: 2 }));
assert.equal(D(m)[0].remaining, 0.17);           // 1.17 - 1
assert.equal(D(m)[1].usable, 1.33);              // 0.17 + 1.17
assert.equal(D(m)[2].remaining, 0.5);            // 1.33 + 1.17 - 2
let t = yearTotals(m, 3);
assert.equal(t.used, 3); assert.equal(t.remainingYear, 11); assert.equal(t.accruedSoFar, 3.5);

// Custom monthly 1.3 with 14 a year: 1.3 each month until 14 is reached (Nov gets 1, Dec 0).
m = computeMonths({ ...DEFAULT_POLICY, monthly: 1.3 }, 1, used({}));
assert.equal(D(m)[9].accrued, 1.3); assert.equal(D(m)[10].accrued, 1); assert.equal(D(m)[11].accrued, 0);
assert.equal(yearTotals(m, 12).entitled, 14);

// Monthly limit 1: even with 3.5 built up, only 1 usable in that month.
m = computeMonths({ ...DEFAULT_POLICY, monthlyLimit: 1 }, 1, used({}));
assert.equal(D(m)[2].usable, 1);
assert.equal(D(m)[2].carriedOut, 3.5);

// No carry forward: unused days lapse each month.
m = computeMonths({ ...DEFAULT_POLICY, carryForward: false }, 1, used({ 2: 1 }));
assert.equal(D(m)[1].usable, 1.17);
t = yearTotals(m, 3);
assert.equal(t.lapsed, 1.33);                 // Jan 1.17 + Feb 0.17
assert.equal(t.remainingYear, 11.67);         // 14 - 1 used - 1.33 lapsed

// Joined in July: accrual starts in July (6 x 1.17 = 7).
m = computeMonths(DEFAULT_POLICY, 7, used({}));
assert.equal(D(m)[5].accrued, 0); assert.equal(yearTotals(m, 12).entitled, 7);

// Per-employee yearly 20.
m = computeMonths({ ...DEFAULT_POLICY, yearly: 20 }, 1, used({}));
assert.equal(D(m)[0].accrued, 1.67); assert.equal(yearTotals(m, 12).entitled, 20);

// Over-use in January (old data) stays January's: February and March have their own credit again.
m = computeMonths(DEFAULT_POLICY, 1, used({ 1: 3 }));
assert.equal(D(m)[0].remaining, 0); assert.equal(D(m)[1].usable, 1.17); assert.equal(D(m)[2].usable, 2.33);

// The real request split: a day is paid if that month still has 1 day left, otherwise loss of pay.
function split(p: any, asks: Record<number, number>) {
  const usedN = Array(13).fill(0), lop = Array(13).fill(0);
  for (let mm = 1; mm <= 12; mm++) for (let k = 0; k < (asks[mm] || 0); k++) {
    if (raw(p, 1, usedN)[mm - 1].remaining >= 1 - 1e-9) usedN[mm]++; else lop[mm]++;
  }
  return { usedN, lop, months: D(raw(p, 1, usedN, lop)) };
}
// 4 days in January with 1.17 built up: 1 paid, 3 loss of pay; February starts again with 1.17 + 0.17.
let sp = split(DEFAULT_POLICY, { 1: 4 });
assert.equal(sp.usedN[1], 1); assert.equal(sp.lop[1], 3); assert.equal(sp.months[1].usable, 1.33);
// Nothing in January: February has 2.33, so 2 days are paid.
sp = split(DEFAULT_POLICY, { 2: 2 });
assert.equal(sp.usedN[2], 2); assert.equal(sp.lop[2], 0); assert.equal(sp.months[2].carriedIn, 0.33);
// 1.5 a month (18 a year): nothing in January, 3 days in February are all paid.
sp = split({ ...DEFAULT_POLICY, yearly: 18 }, { 2: 3 });
assert.equal(sp.usedN[2], 3); assert.equal(sp.lop[2], 0);
// Without an opening balance January only has its own 1.17.
assert.equal(D(raw(DEFAULT_POLICY, 1, used({})))[0].carriedIn, 0);

// Spec example: closing balance = opening + 1.1667 credit - approved leave used.
{
  const months = raw(DEFAULT_POLICY, 1, used({ 2: 1, 4: 1, 5: 1 }));
  const closing = months.map(x => Math.round((x.carriedIn + x.accrued - x.used) * 10000) / 10000);
  assert.deepEqual(closing.slice(0, 6), [1.1667, 1.3333, 2.5, 2.6667, 2.8333, 4]);
  // 1) no leave for three months -> 3.5; full year credits exactly 14, never more.
  assert.equal(Math.round(raw(DEFAULT_POLICY, 1, used({}))[2].carriedOut * 1e6) / 1e6, 3.5);
  assert.equal(yearTotals(raw(DEFAULT_POLICY, 1, used({})), 12).entitled, 14);
  // 2) one leave every month: 14 credited - 12 used = 2 left at year end.
  const all = used(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [i + 1, 1])));
  assert.equal(yearTotals(raw(DEFAULT_POLICY, 1, all), 12).remainingYear, 2);
  // Admin adjustment: +2 in March is added to March's balance and carried on; -1 in May takes a day.
  const adj = Array(13).fill(0); adj[3] = 2; adj[5] = -1;
  const ma = D(raw(DEFAULT_POLICY, 1, used({}), [], [], [], adj));
  assert.equal(ma[2].usable, 5.5); assert.equal(ma[4].adjusted, -1);
  assert.equal(yearTotals(raw(DEFAULT_POLICY, 1, used({}), [], [], [], adj), 12).entitled, 15);
}

// Days beyond a month's balance do not come off later months: the next month starts again from its own credit.
{
  const mn = D(raw(DEFAULT_POLICY, 1, used({ 1: 3 })));
  assert.deepEqual([mn[0].remaining, mn[1].carriedIn, mn[1].remaining], [0, 0, 1.17]);
  assert.equal(LeaveService.fromRow({ yearly: 14, monthly: null, monthlyLimit: null, carryForward: true, allowNegative: true } as any).allowNegative, false); // old policies too
}

// The admin's own plan: Jan 1, Feb 2, Mar 1 ... The year's total is their sum, each month gets exactly its days.
{
  const plan = [1, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2];
  const c = cleanPolicy({ monthCredits: plan, yearly: 99 }); assert.equal(c.yearly, 14); // the total comes from the months
  const mp = D(raw({ ...DEFAULT_POLICY, ...c }, 1, used({ 2: 1 })));
  assert.deepEqual(mp.slice(0, 3).map(x => x.accrued), [1, 2, 1]); assert.deepEqual(mp.slice(0, 3).map(x => x.carriedIn), [0, 1, 2]);
  assert.equal(yearTotals(raw({ ...DEFAULT_POLICY, ...c }, 1, used({})), 12).entitled, 14);
  assert.deepEqual(D(raw({ ...DEFAULT_POLICY, ...c }, 3, used({}))).slice(0, 3).map(x => x.accrued), [0, 0, 1]); // joined in March
  assert.equal(cleanPolicy({ monthCredits: [] }).monthCredits, null); assert.equal(cleanPolicy({ monthCredits: [1, 2] }).monthCredits, undefined); // empty = same every month; not 12 = ignored
}

// Policy cleaning: null monthly = auto, '' limit = no limit, bad values ignored.
assert.deepEqual(cleanPolicy({ yearly: '16', monthly: null, monthlyLimit: '', carryForward: false, junk: 1 }), { yearly: 16, monthly: null, monthlyLimit: null, carryForward: false });
assert.deepEqual(cleanPolicy({ yearly: -2, monthly: 'x' }), {});

// Across the year change, with the real service. Leave starts in December 2026, 1.17 a month.
(async () => {
  const at = (d: string) => new Date(d + 'T00:00:00Z');
  const svc = (policy: any, leaves: string[] = [], adjustments: any[] = []) => new LeaveService({
    setting: { findUnique: async () => null, findMany: async () => [] }, holiday: { findMany: async () => [] },
    employee: { findUnique: async () => ({ leavePolicy: null, joinedAt: policy.joinedAt, leavePolicyRef: { id: 'p', name: 'Company policy', ...DEFAULT_POLICY, ...policy }, shift: { weeklyOffDays: [] }, attendanceRules: null }) },
    attendanceRecord: { findMany: async () => [] },
    leaveAdjustment: { findMany: async ({ where }: any) => adjustments.filter(a => a.year === where.year) },
    leaveRequest: { count: async () => 0, findMany: async ({ where }: any) => leaves.map(x => x.split('/')).filter(([d]) => at(d) >= where.toDate.gte && at(d) <= where.fromDate.lte).map(([d, half]) => ({ id: d, kind: 'LEAVE', status: 'APPROVED', half: half ?? null, dates: [at(d)], fromDate: at(d), toDate: at(d), lopDates: [], paidDays: 1 })) },
  } as any);
  const jan = async (s: LeaveService) => D(await s.balance('e1', 2027))[0];
  // Every year starts fresh: December's unused 1.17 does not move into January, which has only its own 1.17.
  let j = await jan(svc({}));
  assert.equal(j.carriedIn, 0); assert.equal(j.usable, 1.17);
  const t27 = yearTotals(await svc({}).balance('e1', 2027), 1);
  assert.deepEqual([t27.opening, t27.entitled, t27.remainingYear], [0, 14, 14]);
  // Days used or owed in December do not change the new year either.
  assert.equal((await jan(svc({}, ['2026-12-21']))).carriedIn, 0); assert.equal((await jan(svc({}, ['2026-12-21', '2026-12-22', '2026-12-23']))).carriedIn, 0);
  // Half a day in December takes 0.5. With 1.17: two half days are paid, a third is loss of pay.
  const hq = await svc({}).split('e1', ['2026-12-21', '2026-12-22', '2026-12-23'], undefined, 0.5);
  assert.deepEqual([hq.paid.length, hq.lop.length], [2, 1]);
  // Joined on 21 March 2027: leave builds up from March, nothing before; joined before the company started: no change.
  const nj = D(await svc({ joinedAt: new Date('2027-03-21T06:30:00Z') }).balance('e1', 2027)); assert.deepEqual([nj[1].accrued, nj[2].accrued, nj[2].carriedIn], [0, 1.17, 0]);
  assert.equal((await jan(svc({ joinedAt: new Date('2024-01-01') }))).usable, 1.17);
  // Different parts in one request: a full day and an hour of eight (0.125) fit into 1.17; another half day does not.
  const mix: Record<string, number> = { '2026-12-21': 1, '2026-12-22': 0.125, '2026-12-23': 0.5 }, mq = await svc({}).split('e1', Object.keys(mix), undefined, d => mix[d]);
  assert.deepEqual([mq.paid, mq.lop], [['2026-12-21', '2026-12-22'], ['2026-12-23']]);
  // More used than there is: the balance goes below zero, the usable days stay at 0.
  const neg = yearTotals(raw(DEFAULT_POLICY, 12, used({ 12: 4 })), 12); assert.deepEqual([neg.balance, neg.remainingYear], [-2.83, 0]);
  // Four days taken with 1.17 built up: nothing moves, and the new year does not start below zero.
  assert.equal((await jan(svc({}, [], [{ year: 2026, month: 12, kind: 'TAKEN', days: 4 }]))).carriedIn, 0);
  // Carry forward off or a carry limit: also nothing moves into a new year, and 2028 starts fresh too.
  assert.equal((await jan(svc({ carryForward: false }))).carriedIn, 0); assert.equal((await jan(svc({ carryLimit: 1 }))).carriedIn, 0);
  assert.equal(D(await svc({}).balance('e1', 2028))[0].carriedIn, 0);
  // In January only January's 1.17: one day is paid, the second and third are loss of pay.
  let q = await svc({}).split('e1', ['2027-01-04', '2027-01-05', '2027-01-06']);
  assert.deepEqual([q.paid.length, q.lop.length], [1, 2]);
  // One request over New Year: December's day from December, January's from January.
  q = await svc({}).split('e1', ['2026-12-31', '2027-01-04', '2027-01-05']);
  assert.deepEqual([q.paid, q.lop], [['2026-12-31', '2027-01-04'], ['2027-01-05']]);
  console.log('leave balance: all checks passed');
})().catch(e => { console.error(e); process.exit(1); });
