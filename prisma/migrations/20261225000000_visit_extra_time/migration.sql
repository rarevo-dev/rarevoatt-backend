-- Client visit took longer than approved: the employee asks for a later end time, the admin decides.
ALTER TABLE "ClientVisit" ADD COLUMN "plannedTo" TIMESTAMP(3),
ADD COLUMN "extraTo" TIMESTAMP(3),
ADD COLUMN "extraStatus" TEXT,
ADD COLUMN "extraReason" TEXT,
ADD COLUMN "extraNote" TEXT;
