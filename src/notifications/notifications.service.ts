import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { WebSocketGateway, WebSocketServer, OnGatewayConnection } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import * as admin from 'firebase-admin';
import * as webpush from 'web-push';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';

/** Real-time channel: admins join room "admins"; employees join "emp:<id>". */
@WebSocketGateway({ cors: { origin: true }, path: '/ws' })
export class RealtimeGateway implements OnGatewayConnection {
  @WebSocketServer() server: Server;
  constructor(private jwt: JwtService, private prisma: PrismaService) {}
  async handleConnection(s: Socket) {
    try {
      const p: any = await this.jwt.verifyAsync(String(s.handshake.auth?.token || s.handshake.query?.token || ''));
      if (p.kind === 'admin') {
        const ses = p.sid && await this.prisma.adminSession.findUnique({ where: { id: p.sid } });
        if (!ses || ses.endedAt || ses.adminId !== p.sub) return void s.disconnect();
      }
      s.join(p.kind === 'admin' ? 'admins' : `emp:${p.sub}`);
    } catch { s.disconnect(); }
  }
}

@Injectable()
export class NotificationsService implements OnModuleInit {
  private log = new Logger('Notify');
  private fcm = false;
  private web = false;
  constructor(private prisma: PrismaService, private rt: RealtimeGateway) {}

  onModuleInit() {
    const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
    if (b64) { admin.initializeApp({ credential: admin.credential.cert(JSON.parse(Buffer.from(b64, 'base64').toString())) }); this.fcm = true; }
    else this.log.warn('FIREBASE_SERVICE_ACCOUNT_B64 not set: push notifications disabled (in-app + websocket still work)');
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:admin@rarevoindia.com', process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
      this.web = true;
    } else this.log.warn('VAPID keys not set: web app push notifications disabled');
  }

  /** Live dashboard event without a stored notification. */
  emitAdmins(event: string, payload: any) { this.rt.server?.to('admins').emit(event, payload); }

  async toAdmins(type: string, title: string, body: string, data?: any) {
    const n = await this.prisma.notification.create({ data: { forAdmins: true, type, title, body } });
    this.rt.server?.to('admins').emit('notification', { ...n, data });
    return n;
  }

  async toEmployee(employeeId: string, type: string, title: string, body: string) {
    const n = await this.prisma.notification.create({ data: { employeeId, type, title, body } });
    this.rt.server?.to(`emp:${employeeId}`).emit('notification', n);
    if (this.fcm) {
      const tokens = (await this.prisma.deviceRegistration.findMany({ where: { employeeId, fcmToken: { not: null } } })).map(d => d.fcmToken!) ;
      if (tokens.length) await admin.messaging().sendEachForMulticast({ tokens, notification: { title, body }, data: { type } }).catch(e => this.log.error(e.message));
    }
    if (this.web) {
      const subs = await this.prisma.deviceRegistration.findMany({ where: { employeeId, active: true, pushSub: { not: Prisma.DbNull } }, select: { id: true, pushSub: true } });
      for (const s of subs) {
        await webpush.sendNotification(s.pushSub as any, JSON.stringify({ title, body, type, tag: type }), { TTL: 3600 * 12 }).catch(async (e: any) => {
          if (e.statusCode === 404 || e.statusCode === 410) await this.prisma.deviceRegistration.update({ where: { id: s.id }, data: { pushSub: Prisma.DbNull } });
          else this.log.error(`web push: ${e.message}`);
        });
      }
    }
    return n;
  }
}
