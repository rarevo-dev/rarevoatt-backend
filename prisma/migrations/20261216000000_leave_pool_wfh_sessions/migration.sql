-- One leave pool, extra-leave and work-from-home requests, admin sessions per device.
-- Nothing is deleted: the old leave types stay as request reasons and their approved requests count against the pool.
ALTER TYPE "AttendanceStatus" ADD VALUE 'WFH';

ALTER TABLE "Employee" ADD COLUMN "leavePolicy" JSONB;

ALTER TABLE "LeaveRequest" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'LEAVE',
  ADD COLUMN "extraPaid" BOOLEAN, ADD COLUMN "adminNote" TEXT,
  ALTER COLUMN "leaveTypeId" DROP NOT NULL;

INSERT INTO "LeaveType" ("id", "name", "daysYear") VALUES (gen_random_uuid()::text, 'Other', 0) ON CONFLICT ("name") DO NOTHING;
INSERT INTO "Setting" ("key", "value") VALUES ('leavePolicy', '{"yearly":14,"monthly":null,"monthlyLimit":null,"carryForward":true}') ON CONFLICT ("key") DO NOTHING;

CREATE TABLE "AdminSession" (
  "id" TEXT NOT NULL, "adminId" TEXT NOT NULL, "userAgent" TEXT, "device" TEXT, "ip" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMP(3) NOT NULL, "revokedAt" TIMESTAMP(3), "revokedBy" TEXT,
  CONSTRAINT "AdminSession_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AdminSession_adminId_revokedAt_idx" ON "AdminSession"("adminId", "revokedAt");
ALTER TABLE "AdminSession" ADD CONSTRAINT "AdminSession_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "Admin"("id") ON DELETE CASCADE ON UPDATE CASCADE;
