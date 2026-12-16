import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { promises as fs } from 'fs';
import * as path from 'path';
import { PrismaService } from '../common/prisma.service';
import { UPLOAD_DIR } from './attendance.service';

/** Attendance before this date was removed once (the app went live on 16 Dec 2026; earlier days were test data). */
const FRESH_START = '2026-12-16';
const DONE_KEY = 'attendanceClearedBefore';

/**
 * One-time cleanup on start-up: deletes attendance dated before FRESH_START (selfie files, days, check-ins,
 * office arrivals). Leave used by those absences comes back by itself. Runs once; the Setting remembers it.
 */
@Injectable()
export class AttendanceCleanup implements OnApplicationBootstrap {
  private log = new Logger('Cleanup');
  constructor(private prisma: PrismaService) {}

  async onApplicationBootstrap() {
    try { await this.run(); } catch (e) { this.log.error(`Attendance cleanup failed: ${e}`); }
  }

  async run() {
    if (await this.prisma.setting.findUnique({ where: { key: DONE_KEY } })) return null;
    const before = new Date(FRESH_START + 'T00:00:00Z');
    const photos = await this.prisma.attendancePhoto.findMany({ where: { event: { record: { date: { lt: before } } } }, select: { path: true } });
    for (const p of photos) await fs.unlink(path.join(UPLOAD_DIR, p.path)).catch(() => undefined);
    const [records, presences] = await this.prisma.$transaction([
      this.prisma.attendanceRecord.deleteMany({ where: { date: { lt: before } } }), // events, selfies, admin changes cascade
      this.prisma.presence.deleteMany({ where: { date: { lt: before } } }),
      this.prisma.setting.create({ data: { key: DONE_KEY, value: { date: FRESH_START, at: new Date().toISOString() } } }),
    ]);
    await this.prisma.auditLog.create({ data: { actor: 'system', action: 'attendance.cleared_before', target: FRESH_START, meta: { records: records.count, presences: presences.count, photos: photos.length } } });
    this.log.log(`Removed attendance before ${FRESH_START}: ${records.count} days, ${presences.count} arrivals, ${photos.length} selfies`);
    return { records: records.count, presences: presences.count, photos: photos.length };
  }
}
