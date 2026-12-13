import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { WebSocketGateway, WebSocketServer, OnGatewayConnection } from '@nestjs/websockets';
import { JwtService } from '@nestjs/jwt';
import { Server, Socket } from 'socket.io';
import * as admin from 'firebase-admin';
import { PrismaService } from '../common/prisma.service';

/** Real-time channel: admins join room "admins"; employees join "emp:<id>". */
@WebSocketGateway({ cors: { origin: true }, path: '/ws' })
export class RealtimeGateway implements OnGatewayConnection {
  @WebSocketServer() server: Server;
  constructor(private jwt: JwtService) {}
  async handleConnection(s: Socket) {
    try {
      const p: any = await this.jwt.verifyAsync(String(s.handshake.auth?.token || s.handshake.query?.token || ''));
      s.join(p.kind === 'admin' ? 'admins' : `emp:${p.sub}`);
    } catch { s.disconnect(); }
  }
}

@Injectable()
export class NotificationsService implements OnModuleInit {
  private log = new Logger('Notify');
  private fcm = false;
  constructor(private prisma: PrismaService, private rt: RealtimeGateway) {}

  onModuleInit() {
    const b64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;
    if (b64) { admin.initializeApp({ credential: admin.credential.cert(JSON.parse(Buffer.from(b64, 'base64').toString())) }); this.fcm = true; }
    else this.log.warn('FIREBASE_SERVICE_ACCOUNT_B64 not set: push notifications disabled (in-app + websocket still work)');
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
    return n;
  }
}
