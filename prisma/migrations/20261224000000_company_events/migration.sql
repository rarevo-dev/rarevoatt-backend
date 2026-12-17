CREATE TABLE "CompanyEvent" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "note" TEXT,
    "date" DATE NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'CELEBRATION',
    "popup" BOOLEAN NOT NULL DEFAULT true,
    "remindAt" TIMESTAMP(3),
    "remindSent" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CompanyEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CompanyEvent_date_idx" ON "CompanyEvent"("date");
