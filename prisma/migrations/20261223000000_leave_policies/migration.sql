-- Named leave policies; employees can be assigned one (null = the default policy).
CREATE TABLE "LeavePolicy" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "yearly" DOUBLE PRECISION NOT NULL DEFAULT 14,
    "monthly" DOUBLE PRECISION,
    "monthlyLimit" DOUBLE PRECISION,
    "carryForward" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LeavePolicy_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LeavePolicy_name_key" ON "LeavePolicy"("name");

ALTER TABLE "Employee" ADD COLUMN "leavePolicyId" TEXT;
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_leavePolicyId_fkey" FOREIGN KEY ("leavePolicyId") REFERENCES "LeavePolicy"("id") ON DELETE SET NULL ON UPDATE CASCADE;
