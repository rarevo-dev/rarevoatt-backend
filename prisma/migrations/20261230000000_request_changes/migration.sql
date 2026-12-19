-- A request (leave, work from home, client visit) can be changed later: who changed it, when, and what it was before.
ALTER TABLE "LeaveRequest" ADD COLUMN "changedAt" TIMESTAMP(3), ADD COLUMN "changedBy" TEXT, ADD COLUMN "changedFrom" TEXT;
ALTER TABLE "ClientVisit" ADD COLUMN "changedAt" TIMESTAMP(3), ADD COLUMN "changedBy" TEXT, ADD COLUMN "changedFrom" TEXT;
