-- Detection settings per office and shift (missing values use the defaults in src/attendance/detection.ts).
ALTER TABLE "Office" ADD COLUMN "detection" JSONB;
ALTER TABLE "Shift" ADD COLUMN "detection" JSONB;
-- How sure the server was of each event.
ALTER TABLE "AttendanceEvent" ADD COLUMN "accuracyM" DOUBLE PRECISION, ADD COLUMN "confidence" TEXT, ADD COLUMN "confirmedAt" TIMESTAMP(3);
-- An entry / exit waiting to be confirmed, and the last place reported (to spot impossible jumps).
ALTER TABLE "Presence" ADD COLUMN "pendingKind" TEXT, ADD COLUMN "pendingAt" TIMESTAMP(3), ADD COLUMN "zoneLat" DOUBLE PRECISION, ADD COLUMN "zoneLng" DOUBLE PRECISION, ADD COLUMN "zoneAccuracyM" DOUBLE PRECISION;
-- Admin decision on time beyond the full day.
ALTER TABLE "AttendanceRecord" ADD COLUMN "overtimeStatus" TEXT, ADD COLUMN "overtimeDecidedMin" INTEGER, ADD COLUMN "overtimeNote" TEXT, ADD COLUMN "overtimeBy" TEXT;
CREATE TABLE "AttendanceException" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "kind" TEXT NOT NULL,
    "detail" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'OPEN',
    "note" TEXT,
    "resolvedBy" TEXT,
    "resolvedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AttendanceException_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AttendanceException_employeeId_date_kind_key" ON "AttendanceException"("employeeId", "date", "kind");
CREATE INDEX "AttendanceException_status_date_idx" ON "AttendanceException"("status", "date");
ALTER TABLE "AttendanceException" ADD CONSTRAINT "AttendanceException_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
