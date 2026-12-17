-- Leave already taken, set by an admin (counts as used).
ALTER TABLE "LeaveAdjustment" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'ADJUST';
