// Run: npx ts-node test/day.spec.ts
import * as assert from 'assert';
import { computeDay, resolveRules, cleanRules, DayRules } from '../src/attendance/rules';

const t = (hm: string) => new Date(`2026-12-16T${hm}:00+05:30`);
const R: DayRules = { breakMinutes: 60, breakPaid: true, maxExitMinutes: 30, maxExitsPerDay: null, exitGraceMinutes: 5, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540 };
const exit = (out: string, back?: string, method = 'auto') => [{ type: 'BREAK_START', at: t(out), source: 'geofence', method }, ...(back ? [{ type: 'BREAK_END', at: t(back), source: 'geofence', method: 'auto' }] : [])];

// 9:30-18:30, three exits: 20 + 45 + 3 (ignored, under the 5 min grace) min, and a 15 min manual break.
const ev = [...exit('11:00', '11:20'), ...exit('13:00', '13:45'), ...exit('16:00', '16:03'), { type: 'BREAK_START', at: t('17:00'), source: 'app' }, { type: 'BREAK_END', at: t('17:15'), source: 'app' }];
let d = computeDay(ev, t('09:30'), t('18:30'), [], R);
assert.equal(d.exitCount, 2); assert.equal(d.exitMinutes, 65);
assert.equal(d.breakMinutes, 80);                     // 20 + 45 + 15
assert.equal(d.extraBreakMinutes, 20); assert.equal(d.breakLeft, 0);
assert.equal(d.workMinutes, 540 - 20);                // paid break: only the extra 20 min is cut
assert.equal(d.shortHours, false); assert.equal(d.halfDay, false);

// Unpaid break: all 80 min cut -> 460 < 480 = short hours.
d = computeDay(ev, t('09:30'), t('18:30'), [], { ...R, breakPaid: false });
assert.equal(d.workMinutes, 460); assert.equal(d.shortHours, true);

// A client visit covering an exit is work, not break.
d = computeDay(exit('13:00', '13:45'), t('09:30'), t('18:30'), [{ fromAt: t('13:00'), toAt: t('14:00') }], R);
assert.equal(d.breakMinutes, 0); assert.equal(d.visitMinutes, 45); assert.equal(d.exits[0].visit, true); assert.equal(d.workMinutes, 540);

// Open day, out right now (left 12:00, now 12:40): counts as an exit in progress.
d = computeDay(exit('12:00'), t('09:30'), t('12:40'), [], R);
assert.equal(d.outNow, true); assert.equal(d.exitCount, 1); assert.equal(d.exits[0].back, null); assert.equal(d.exits[0].minutes, 40);
assert.equal(d.breakLeft, 20); assert.equal(d.workMinutes, 190);

// Extra hours after check-out are added to worked hours (overtime is only what goes beyond the full day).
d = computeDay([{ type: 'EXTRA_IN', at: t('19:00') }, { type: 'EXTRA_OUT', at: t('20:00') }], t('09:30'), t('12:30'), [], R);
assert.equal(d.workMinutes, 240); assert.equal(d.halfDay, false); assert.equal(d.overtimeMin, 0); // 3h + 1h extra = 4h worked

// Leaving the office = checked out: 9:30-18:30 with 13:00-14:00 out -> 8h worked, the hour out is not paid break.
d = computeDay([...exit('13:00', '14:00'), { type: 'BREAK_START', at: t('16:00'), source: 'app' }, { type: 'BREAK_END', at: t('16:15'), source: 'app' }], t('09:30'), t('18:30'), [], { ...R, exitIsCheckout: true });
assert.equal(d.outMinutes, 60); assert.equal(d.breakMinutes, 15); assert.equal(d.extraBreakMinutes, 0); assert.equal(d.workMinutes, 480);

// Admin marks time as worked: an hour while out of the office is not break; time outside check-in..out is added.
const M = (a: string, b: string) => ({ fromAt: t(a), toAt: t(b) });
d = computeDay(exit('13:00', '14:00'), t('09:30'), t('18:30'), [], { ...R, breakPaid: false }, [M('13:00', '14:00')]);
assert.equal(d.breakMinutes, 0); assert.equal(d.workMinutes, 540); assert.equal(d.exitCount, 1);
d = computeDay([], t('18:13'), t('18:17'), [], R, [M('09:30', '18:30')]);   // 4 min worked, admin marks the full shift
assert.equal(d.workMinutes, 540); assert.equal(d.halfDay, false);
d = computeDay([], null, null, [], R, [M('10:00', '11:00'), M('10:30', '12:00')]); // no check-in, overlapping ranges
assert.equal(d.workMinutes, 120); assert.equal(d.manualMinutes, 120); assert.equal(d.halfDay, true);

// Additional hours still running (started 18:30, now 19:20): counted live in worked hours.
d = computeDay([{ type: 'EXTRA_IN', at: t('18:30') }], t('09:30'), t('18:00'), [], R, [], t('19:20'));
assert.equal(d.extraMinutes, 50); assert.equal(d.workMinutes, 510 + 50);

// Rules: shift -> company -> employee override.
const shift = { breakMinutes: 45, breakPaid: false, maxExitMinutes: 20, maxExitsPerDay: 3, exitDelayMinutes: 10, minWorkMinutes: 480, halfDayMinutes: 240, overtimeAfterMin: 540 };
let r = resolveRules(shift, { wfhMonthlyLimit: 4 }, { breakMinutes: 90, maxExitsPerDay: null });
assert.equal(r.rules.breakMinutes, 90); assert.equal(r.rules.breakPaid, false); assert.equal(r.rules.maxExitsPerDay, null);
assert.equal(r.rules.wfhMonthlyLimit, 4); assert.equal(r.rules.wfhRequiresCheckIn, true); assert.equal(r.rules.exitGraceMinutes, 10);
r = resolveRules(null, { wfhRequiresCheckIn: false }, null);
assert.equal(r.rules.breakMinutes, 60); assert.equal(r.rules.breakPaid, true); assert.equal(r.rules.wfhMonthlyLimit, null); assert.equal(r.rules.wfhRequiresCheckIn, false);
assert.deepEqual(cleanRules({ breakMinutes: '30', breakPaid: 'x', maxExitMinutes: '', wfhMonthlyLimit: 3, junk: 1 }), { breakMinutes: 30, maxExitMinutes: null, wfhMonthlyLimit: 3 });

console.log('day calculations: all checks passed');
