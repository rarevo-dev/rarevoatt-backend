import { PrismaClient } from '@prisma/client';

/**
 * Attendance rules for one employee: the shift's values, then company settings, then the employee's own overrides
 * (Employee.attendanceRules). A missing override key uses the shift / company value.
 */
export interface DayRules {
  breakMinutes: number;          // allowed break per day
  breakPaid: boolean;            // break within the allowance counts as working time
  maxExitMinutes: number | null; // one exit longer than this alerts (null = never)
  maxExitsPerDay: number | null; // more exits than this alerts (null = no limit)
  exitGraceMinutes: number;      // exits shorter than this are ignored
  minWorkMinutes: number;        // full day
  halfDayMinutes: number;        // below this = half day
  overtimeAfterMin: number;
}
export interface Rules extends DayRules { wfhMonthlyLimit: number | null; wfhRequiresCheckIn: boolean }
export type RulesOverride = Partial<Pick<Rules, 'breakMinutes' | 'breakPaid' | 'maxExitMinutes' | 'maxExitsPerDay' | 'wfhMonthlyLimit'>>;

const int = (v: any, max = 1440) => (v === null || v === '' ? null : Number.isFinite(+v) && +v >= 0 ? Math.min(max, Math.round(+v)) : undefined);

/** Cleans an override from a request body or the database. Invalid keys are left out; null means "no limit" where allowed. */
export function cleanRules(b: any): RulesOverride {
  const o: RulesOverride = {};
  if (!b || typeof b !== 'object') return o;
  if ('breakMinutes' in b && int(b.breakMinutes) != null) o.breakMinutes = int(b.breakMinutes)!;
  if ('breakPaid' in b && typeof b.breakPaid === 'boolean') o.breakPaid = b.breakPaid;
  if ('maxExitMinutes' in b && int(b.maxExitMinutes) !== undefined) o.maxExitMinutes = int(b.maxExitMinutes);
  if ('maxExitsPerDay' in b && int(b.maxExitsPerDay, 100) !== undefined) o.maxExitsPerDay = int(b.maxExitsPerDay, 100);
  if ('wfhMonthlyLimit' in b && int(b.wfhMonthlyLimit, 31) !== undefined) o.wfhMonthlyLimit = int(b.wfhMonthlyLimit, 31);
  return o;
}

type ShiftLike = { breakMinutes: number; breakPaid: boolean; maxExitMinutes: number | null; maxExitsPerDay: number | null; exitDelayMinutes: number; minWorkMinutes: number; halfDayMinutes: number; overtimeAfterMin: number } | null | undefined;

export function resolveRules(shift: ShiftLike, company: { wfhMonthlyLimit?: any; wfhRequiresCheckIn?: any }, override: any): { rules: Rules; base: Rules; override: RulesOverride } {
  const base: Rules = {
    breakMinutes: shift?.breakMinutes ?? 60, breakPaid: shift?.breakPaid ?? true,
    maxExitMinutes: shift ? shift.maxExitMinutes : 30, maxExitsPerDay: shift?.maxExitsPerDay ?? null,
    exitGraceMinutes: shift?.exitDelayMinutes ?? 15,
    minWorkMinutes: shift?.minWorkMinutes ?? 480, halfDayMinutes: shift?.halfDayMinutes ?? 240, overtimeAfterMin: shift?.overtimeAfterMin ?? 540,
    wfhMonthlyLimit: int(company.wfhMonthlyLimit, 31) ?? null, wfhRequiresCheckIn: company.wfhRequiresCheckIn !== false,
  };
  const o = cleanRules(override);
  return { rules: { ...base, ...o }, base, override: o };
}

/** Rules for one employee, read from the database. */
export async function loadRules(prisma: Pick<PrismaClient, 'employee' | 'setting'>, employeeId: string) {
  const [e, settings] = await Promise.all([
    prisma.employee.findUnique({ where: { id: employeeId }, select: { attendanceRules: true, shift: true } }),
    prisma.setting.findMany({ where: { key: { in: ['wfhMonthlyLimit', 'wfhRequiresCheckIn'] } } }),
  ]);
  const company = Object.fromEntries(settings.map(s => [s.key, s.value as any]));
  return resolveRules(e?.shift, company, e?.attendanceRules);
}

export interface DayEvent { type: string; at: Date; source?: string | null; method?: string | null }
export interface Exit { out: Date; back: Date | null; minutes: number; visit: boolean }

/**
 * One day's numbers from its events, up to `end` (check-out time, or now while the day is open).
 * - Breaks: BREAK_START..BREAK_END. Those started by leaving the office area are exits; exits shorter than the
 *   grace are ignored. Time covered by an approved client visit is work, not break.
 * - Extra break = break beyond the allowance. Worked = span minus extra break (paid break) or minus all break.
 */
export function computeDay(events: DayEvent[], checkIn: Date, end: Date, visits: { fromAt: Date; toAt: Date }[], r: DayRules) {
  const sorted = [...events].sort((a, b) => +a.at - +b.at);
  const spans: { a: number; b: number; open: boolean; exit: boolean; visitStart: boolean }[] = [];
  let cur: DayEvent | null = null, xStart: number | null = null, extraMs = 0;
  for (const ev of sorted) {
    if (ev.type === 'BREAK_START' && !cur) cur = ev;
    else if (ev.type === 'BREAK_END' && cur) { spans.push({ a: +cur.at, b: Math.min(+ev.at, +end), open: false, exit: cur.source === 'geofence', visitStart: cur.method === 'visit' }); cur = null; }
    else if (ev.type === 'EXTRA_IN' && xStart == null) xStart = +ev.at;
    else if (ev.type === 'EXTRA_OUT' && xStart != null) { extraMs += +ev.at - xStart; xStart = null; }
  }
  if (cur) spans.push({ a: +cur.at, b: +end, open: true, exit: cur.source === 'geofence', visitStart: cur.method === 'visit' });
  const grace = r.exitGraceMinutes * 60e3;
  let breakMs = 0, visitMs = 0, exitMs = 0;
  const exits: Exit[] = [];
  for (const s of spans) {
    if (s.b <= s.a) continue;
    if (s.exit && !s.open && s.b - s.a < grace) continue; // a short step outside the area
    let v = 0;
    for (const x of visits) v += Math.max(0, Math.min(s.b, +x.toAt) - Math.max(s.a, +x.fromAt));
    v = Math.min(v, s.b - s.a);
    breakMs += s.b - s.a - v; visitMs += v;
    if (s.exit) { exitMs += s.b - s.a; exits.push({ out: new Date(s.a), back: s.open ? null : new Date(s.b), minutes: Math.round((s.b - s.a) / 60000), visit: s.visitStart || v > 0 }); }
  }
  const min = (ms: number) => Math.round(ms / 60000);
  const breakMinutes = min(breakMs), visitMinutes = min(visitMs), extraMinutes = min(extraMs);
  const extraBreakMinutes = Math.max(0, breakMinutes - r.breakMinutes);
  const span = Math.max(0, min(+end - +checkIn));
  const workMinutes = Math.max(0, span - (r.breakPaid ? extraBreakMinutes : breakMinutes));
  const halfDay = workMinutes < r.halfDayMinutes;
  return {
    workMinutes, breakMinutes, visitMinutes, extraMinutes, extraBreakMinutes,
    breakAllowed: r.breakMinutes, breakLeft: Math.max(0, r.breakMinutes - breakMinutes), breakPaid: r.breakPaid,
    exitCount: exits.length, exitMinutes: min(exitMs), exits,
    overtimeMin: Math.max(0, workMinutes - r.overtimeAfterMin) + extraMinutes,
    halfDay, shortHours: !halfDay && workMinutes < r.minWorkMinutes,
    targetMinutes: r.minWorkMinutes, outNow: spans.some(s => s.open && s.exit),
  };
}
export type DayNumbers = ReturnType<typeof computeDay>;
