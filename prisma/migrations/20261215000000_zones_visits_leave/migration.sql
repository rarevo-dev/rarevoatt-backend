ALTER TYPE "EventType" ADD VALUE 'EXTRA_IN';
ALTER TYPE "EventType" ADD VALUE 'EXTRA_OUT';

ALTER TABLE "OfficeGeofence" ADD COLUMN "shape" TEXT NOT NULL DEFAULT 'CIRCLE',
  ADD COLUMN "northM" DOUBLE PRECISION, ADD COLUMN "southM" DOUBLE PRECISION,
  ADD COLUMN "eastM" DOUBLE PRECISION, ADD COLUMN "westM" DOUBLE PRECISION,
  ADD COLUMN "rotationDeg" DOUBLE PRECISION NOT NULL DEFAULT 0;

ALTER TABLE "AttendanceRecord" ADD COLUMN "visitMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "extraMinutes" INTEGER NOT NULL DEFAULT 0, ADD COLUMN "leaveDeduct" TEXT;

ALTER TABLE "Presence" ADD COLUMN "zoneInside" BOOLEAN, ADD COLUMN "zoneAt" TIMESTAMP(3), ADD COLUMN "unknownAlertAt" TIMESTAMP(3);

ALTER TABLE "LeaveType" ADD COLUMN "carryForward" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "monthlyLimit" DOUBLE PRECISION, ADD COLUMN "forAbsence" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "LeaveRequest" ADD COLUMN "dates" DATE[], ADD COLUMN "paidDays" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN "lopDays" DOUBLE PRECISION NOT NULL DEFAULT 0, ADD COLUMN "lopDates" DATE[];
-- Existing requests: paid for their whole range
UPDATE "LeaveRequest" SET "paidDays" = ("toDate" - "fromDate") + 1 WHERE "status" = 'APPROVED';

ALTER TABLE "DeviceRequest" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'DEVICE', ADD COLUMN "usedAt" TIMESTAMP(3);
UPDATE "DeviceRequest" SET "usedAt" = "decidedAt" WHERE "status" = 'APPROVED';

CREATE TABLE "ClientVisit" (
  "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL, "date" DATE NOT NULL,
  "fromAt" TIMESTAMP(3) NOT NULL, "toAt" TIMESTAMP(3) NOT NULL, "client" TEXT NOT NULL, "purpose" TEXT,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "adminNote" TEXT, "decidedBy" TEXT, "decidedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ClientVisit_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ClientVisit_employeeId_date_idx" ON "ClientVisit"("employeeId", "date");
CREATE INDEX "ClientVisit_status_createdAt_idx" ON "ClientVisit"("status", "createdAt");
ALTER TABLE "ClientVisit" ADD CONSTRAINT "ClientVisit_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
