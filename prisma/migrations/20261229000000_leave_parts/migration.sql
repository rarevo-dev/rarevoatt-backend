-- Leave per date: full day, first / second half, or hours. Working on a leave day gives the leave back.
ALTER TABLE "LeaveRequest" ADD COLUMN "leaveFrom" TEXT, ADD COLUMN "leaveTo" TEXT, ADD COLUMN "weight" DOUBLE PRECISION, ADD COLUMN "groupId" TEXT;
ALTER TABLE "AttendanceRecord" ADD COLUMN "leaveWeight" DOUBLE PRECISION, ADD COLUMN "leaveFrom" TEXT, ADD COLUMN "leaveTo" TEXT, ADD COLUMN "leaveUsed" DOUBLE PRECISION;
