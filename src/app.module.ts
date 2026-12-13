import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './common/prisma.service';
import { AuthGuard } from './common/auth.guard';
import { AuthController } from './auth/auth.controller';
import { DepartmentsController, EmployeesController } from './employees/employees.controller';
import { OfficesController, ShiftsController } from './offices/offices.controller';
import { AttendanceController, MyAttendanceController } from './attendance/attendance.controller';
import { AttendanceService } from './attendance/attendance.service';
import { LeaveController } from './leave/leave.controller';
import { NotificationsService, RealtimeGateway } from './notifications/notifications.service';
import { NotificationsController } from './notifications/notifications.controller';
import { ReportsController } from './reports/reports.controller';
import { AdminReleaseController, AppReleaseController } from './app-release/app-release.controller';
import { AdminController } from './admin/admin.controller';
import { HealthController } from './health.controller';

@Module({
  imports: [
    PrismaModule,
    ScheduleModule.forRoot(),
    JwtModule.register({ global: true, secret: process.env.JWT_SECRET }),
  ],
  controllers: [HealthController, AuthController, EmployeesController, DepartmentsController, OfficesController, ShiftsController, AttendanceController, MyAttendanceController, LeaveController, NotificationsController, ReportsController, AppReleaseController, AdminReleaseController, AdminController],
  providers: [{ provide: APP_GUARD, useClass: AuthGuard }, AttendanceService, NotificationsService, RealtimeGateway],
})
export class AppModule {}
