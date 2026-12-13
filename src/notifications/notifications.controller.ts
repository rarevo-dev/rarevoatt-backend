import { Controller, Get, Param, Post } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Principal, User } from '../common/auth.guard';

@Controller('notifications')
export class NotificationsController {
  constructor(private prisma: PrismaService) {}
  private where(u: Principal) { return u.kind === 'admin' ? { forAdmins: true } : { employeeId: u.id }; }
  @Get() list(@User() u: Principal) { return this.prisma.notification.findMany({ where: this.where(u), orderBy: { createdAt: 'desc' }, take: 100 }); }
  @Get('unread-count') async count(@User() u: Principal) { return { count: await this.prisma.notification.count({ where: { ...this.where(u), read: false } }) }; }
  @Post(':id/read') read(@User() u: Principal, @Param('id') id: string) { return this.prisma.notification.updateMany({ where: { id, ...this.where(u) }, data: { read: true } }); }
  @Post('read-all') readAll(@User() u: Principal) { return this.prisma.notification.updateMany({ where: this.where(u), data: { read: true } }); }
}
