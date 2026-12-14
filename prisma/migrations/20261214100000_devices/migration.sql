-- AlterEnum
ALTER TYPE "Platform" ADD VALUE 'WEB';

-- AlterTable
ALTER TABLE "DeviceRegistration" ADD COLUMN     "active" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "challenge" TEXT,
ADD COLUMN     "credCounter" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "credId" TEXT,
ADD COLUMN     "credKey" BYTEA,
ADD COLUMN     "firstLat" DOUBLE PRECISION,
ADD COLUMN     "firstLng" DOUBLE PRECISION,
ADD COLUMN     "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "lastLat" DOUBLE PRECISION,
ADD COLUMN     "lastLng" DOUBLE PRECISION,
ADD COLUMN     "loggedOutAt" TIMESTAMP(3),
ADD COLUMN     "model" TEXT,
ADD COLUMN     "os" TEXT,
ADD COLUMN     "pushSub" JSONB,
ADD COLUMN     "userAgent" TEXT;

-- CreateTable
CREATE TABLE "DeviceEvent" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "deviceId" TEXT,
    "platform" "Platform",
    "model" TEXT,
    "action" TEXT NOT NULL,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "ip" TEXT,
    "note" TEXT,
    "byAdminId" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceEvent_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeviceRequest" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "platform" "Platform",
    "model" TEXT,
    "note" TEXT,
    "latitude" DOUBLE PRECISION,
    "longitude" DOUBLE PRECISION,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "adminNote" TEXT,
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeviceRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "DeviceEvent_employeeId_at_idx" ON "DeviceEvent"("employeeId", "at");

-- CreateIndex
CREATE INDEX "DeviceRequest_status_createdAt_idx" ON "DeviceRequest"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "DeviceEvent" ADD CONSTRAINT "DeviceEvent_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeviceRequest" ADD CONSTRAINT "DeviceRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Existing registrations are phones that are logged in now (logout used to delete the row).
-- Keep only each employee's most recent one active, so the one-device rule starts from today's state.
UPDATE "DeviceRegistration" d SET "active" = false
WHERE EXISTS (SELECT 1 FROM "DeviceRegistration" o WHERE o."employeeId" = d."employeeId" AND o."lastSeen" > d."lastSeen");
