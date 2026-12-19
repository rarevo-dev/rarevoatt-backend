-- An employee asks for time of a day to be counted (came late, short, loss of pay, phone did not record); the admin approves.
CREATE TABLE "TimeCorrection" (
  "id" TEXT NOT NULL, "employeeId" TEXT NOT NULL, "date" DATE NOT NULL, "fromAt" TIMESTAMP(3) NOT NULL, "toAt" TIMESTAMP(3) NOT NULL, "reason" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "adminNote" TEXT, "decidedBy" TEXT, "decidedAt" TIMESTAMP(3), "adjustmentId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TimeCorrection_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "TimeCorrection_employeeId_date_idx" ON "TimeCorrection"("employeeId", "date");
CREATE INDEX "TimeCorrection_status_createdAt_idx" ON "TimeCorrection"("status", "createdAt");
ALTER TABLE "TimeCorrection" ADD CONSTRAINT "TimeCorrection_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
