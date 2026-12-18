-- Half-day leave: FIRST or SECOND half of each chosen day (null = full days). The day's record remembers it.
ALTER TABLE "LeaveRequest" ADD COLUMN "half" TEXT;
ALTER TABLE "AttendanceRecord" ADD COLUMN "leaveHalf" TEXT;
