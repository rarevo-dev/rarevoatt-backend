-- Negative leave balance option and carry-forward limit per leave policy.
ALTER TABLE "LeavePolicy" ADD COLUMN "carryLimit" DOUBLE PRECISION, ADD COLUMN "allowNegative" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "maxNegative" DOUBLE PRECISION;
