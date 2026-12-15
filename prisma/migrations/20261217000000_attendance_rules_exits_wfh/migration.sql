-- Attendance rules (break allowance, paid break, exit limits), exits per day, extra break, short hours, work from home.
ALTER TABLE "Employee" ADD COLUMN "attendanceRules" JSONB;

ALTER TABLE "Shift" ADD COLUMN "breakPaid" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "maxExitMinutes" INTEGER DEFAULT 30,
  ADD COLUMN "maxExitsPerDay" INTEGER;

ALTER TABLE "AttendanceRecord" ADD COLUMN "exitCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "exitMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "extraBreakMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "shortHours" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "wfh" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "longExitAlertAt" TIMESTAMP(3);

-- Past days: exits = automatic breaks (left the office area), extra break against the shift's break, WFH days.
UPDATE "AttendanceRecord" r SET "exitCount" = x.n
  FROM (SELECT "recordId", COUNT(*)::int AS n FROM "AttendanceEvent" WHERE "type" = 'BREAK_START' AND "source" = 'geofence' GROUP BY "recordId") x
  WHERE x."recordId" = r."id";
UPDATE "AttendanceRecord" r SET "extraBreakMinutes" = GREATEST(0, r."breakMinutes" - s."breakMinutes")
  FROM "Employee" e JOIN "Shift" s ON s."id" = e."shiftId"
  WHERE e."id" = r."employeeId" AND r."breakMinutes" > s."breakMinutes";
UPDATE "AttendanceRecord" SET "wfh" = true WHERE "status" = 'WFH';
