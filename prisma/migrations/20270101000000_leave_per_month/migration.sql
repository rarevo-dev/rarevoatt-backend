-- A leave policy can give a different number of days each month (e.g. Jan 1, Feb 2, Mar 1); empty = the same every month.
ALTER TABLE "LeavePolicy" ADD COLUMN "monthCredits" DOUBLE PRECISION[] DEFAULT ARRAY[]::DOUBLE PRECISION[];
