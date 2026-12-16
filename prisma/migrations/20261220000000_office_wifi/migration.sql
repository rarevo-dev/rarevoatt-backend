-- Office WiFi: check in / out on office WiFi or by GPS.
CREATE TABLE "OfficeWifi" (
    "id" TEXT NOT NULL,
    "officeId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "ssid" TEXT,
    "bssid" TEXT,
    "publicIp" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OfficeWifi_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "OfficeWifi_officeId_idx" ON "OfficeWifi"("officeId");
ALTER TABLE "OfficeWifi" ADD CONSTRAINT "OfficeWifi_officeId_fkey" FOREIGN KEY ("officeId") REFERENCES "Office"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AttendanceEvent" ADD COLUMN "wifi" TEXT;

-- WiFi seen by employees' phones inside the office area (admin can add it in one tap).
CREATE TABLE "WifiSighting" (
    "id" TEXT NOT NULL,
    "officeId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "ssid" TEXT,
    "bssid" TEXT,
    "publicIp" TEXT,
    "employeeId" TEXT,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "count" INTEGER NOT NULL DEFAULT 1,
    CONSTRAINT "WifiSighting_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WifiSighting_officeId_key_key" ON "WifiSighting"("officeId", "key");

-- Special access: check in from anywhere.
ALTER TABLE "Employee" ADD COLUMN "anywhereAccess" BOOLEAN NOT NULL DEFAULT false;
