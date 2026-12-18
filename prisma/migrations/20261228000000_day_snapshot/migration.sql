-- What a finished day was measured against, kept with the day: later shift or policy changes do not alter it.
-- needMinutes: hours needed (0 = weekly off / holiday, half with half-day leave). arrivalLateMin: late at arrival.
-- Both are filled for existing finished days when the server starts. Undo: drop the two columns.
ALTER TABLE "AttendanceRecord" ADD COLUMN "needMinutes" INTEGER, ADD COLUMN "arrivalLateMin" INTEGER;
