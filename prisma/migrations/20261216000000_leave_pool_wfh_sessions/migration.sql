-- One leave pool, extra-leave and work-from-home requests. (Admin sessions come from 20261215120000_admin_sessions_roles.)
-- Nothing is deleted: the old leave types stay as request reasons and their approved requests count against the pool.
ALTER TYPE "AttendanceStatus" ADD VALUE 'WFH';

ALTER TABLE "Employee" ADD COLUMN "leavePolicy" JSONB;

ALTER TABLE "LeaveRequest" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'LEAVE',
  ADD COLUMN "extraPaid" BOOLEAN, ADD COLUMN "adminNote" TEXT,
  ALTER COLUMN "leaveTypeId" DROP NOT NULL;

INSERT INTO "LeaveType" ("id", "name", "daysYear") VALUES (gen_random_uuid()::text, 'Other', 0) ON CONFLICT ("name") DO NOTHING;
INSERT INTO "Setting" ("key", "value") VALUES ('leavePolicy', '{"yearly":14,"monthly":null,"monthlyLimit":null,"carryForward":true}') ON CONFLICT ("key") DO NOTHING;
