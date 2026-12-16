-- Admin changes to a day: status override and time marked as worked.
ALTER TABLE "AttendanceRecord" ADD COLUMN "statusOverride" "AttendanceStatus",
  ADD COLUMN "adjustNote" TEXT,
  ADD COLUMN "origStatus" "AttendanceStatus",
  ADD COLUMN "origLeaveDeduct" TEXT,
  ADD COLUMN "adminCreated" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "AttendanceAdjustment" (
  "id" TEXT NOT NULL, "recordId" TEXT NOT NULL, "employeeId" TEXT NOT NULL,
  "fromAt" TIMESTAMP(3) NOT NULL, "toAt" TIMESTAMP(3) NOT NULL, "note" TEXT, "byAdminId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AttendanceAdjustment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AttendanceAdjustment_recordId_idx" ON "AttendanceAdjustment"("recordId");
ALTER TABLE "AttendanceAdjustment" ADD CONSTRAINT "AttendanceAdjustment_recordId_fkey" FOREIGN KEY ("recordId") REFERENCES "AttendanceRecord"("id") ON DELETE CASCADE ON UPDATE CASCADE;
