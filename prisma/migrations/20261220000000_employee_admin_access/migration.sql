-- An employee can be given an admin-site login with a role.
ALTER TABLE "Admin" ADD COLUMN "employeeId" TEXT;
CREATE UNIQUE INDEX "Admin_employeeId_key" ON "Admin"("employeeId");
ALTER TABLE "Admin" ADD CONSTRAINT "Admin_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;
