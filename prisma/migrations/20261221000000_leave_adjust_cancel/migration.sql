-- Manual leave balance changes with a reason; cancelling an approved leave gives the days back.
ALTER TYPE "LeaveStatus" ADD VALUE 'CANCELLED';
ALTER TABLE "LeaveRequest" ADD COLUMN "cancelledAt" TIMESTAMP(3), ADD COLUMN "cancelledBy" TEXT;
CREATE TABLE "LeaveAdjustment" (
  "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL, "year" INTEGER NOT NULL, "month" INTEGER NOT NULL,
  "days" DOUBLE PRECISION NOT NULL, "reason" TEXT NOT NULL, "byAdminId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "LeaveAdjustment_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "LeaveAdjustment_employeeId_year_idx" ON "LeaveAdjustment"("employeeId", "year");
ALTER TABLE "LeaveAdjustment" ADD CONSTRAINT "LeaveAdjustment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
