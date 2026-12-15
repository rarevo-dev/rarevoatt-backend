// Run: npx ts-node test/leave-balance.spec.ts
import * as assert from 'assert';
import { computeMonths as raw, displayMonths, yearTotals, DEFAULT_POLICY, cleanPolicy } from '../src/leave/leave.service';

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

// Over-use (e.g. 3 days in Jan under an old policy) comes off the next months.
m = computeMonths(DEFAULT_POLICY, 1, used({ 1: 3 }));
assert.equal(D(m)[0].remaining, 0); assert.equal(D(m)[1].usable, 0); assert.equal(D(m)[2].usable, 0.5);
assert.equal(yearTotals(m, 12).remainingThisMonth, 11); assert.equal(yearTotals(m, 12).remainingYear, 11);

// Policy cleaning: null monthly = auto, '' limit = no limit, bad values ignored.
assert.deepEqual(cleanPolicy({ yearly: '16', monthly: null, monthlyLimit: '', carryForward: false, junk: 1 }), { yearly: 16, monthly: null, monthlyLimit: null, carryForward: false });
assert.deepEqual(cleanPolicy({ yearly: -2, monthly: 'x' }), {});

console.log('leave balance: all checks passed');
