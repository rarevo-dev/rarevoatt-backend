-- Greeting pop-up: an emoji and an animation for each holiday and event, and birthdays.
ALTER TABLE "CompanyEvent" ADD COLUMN "emoji" TEXT, ADD COLUMN "effect" TEXT;
ALTER TABLE "Holiday" ADD COLUMN "emoji" TEXT, ADD COLUMN "effect" TEXT;
ALTER TABLE "Employee" ADD COLUMN "birthDate" DATE;
