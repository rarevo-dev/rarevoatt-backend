import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma.service';
import { Kind, Principal, User } from '../common/auth.guard';
import { NotificationsService } from '../notifications/notifications.service';
import { audit } from '../common/audit';
import { dateOnly, localParts } from '../common/time';

const TZ = 'Asia/Kolkata';
const KINDS = ['CELEBRATION', 'EVENT', 'ANNOUNCEMENT'];
export const EFFECTS = ['CONFETTI', 'FLOWERS', 'SNOW', 'BALLOONS', 'FIREWORKS', 'HEARTS', 'NONE'];
/** Emoji (a few characters) and animation of a greeting; empty = chosen by the app. */
export function greetingLook(b: any) {
  const d: any = {};
  if (b?.emoji !== undefined) d.emoji = String(b.emoji || '').trim().slice(0, 16) || null;
  if (b?.effect !== undefined) { if (b.effect && !EFFECTS.includes(b.effect)) throw new BadRequestException('Unknown animation'); d.effect = b.effect || null; }
  return d;
}
const ICS = 'https://calendar.google.com/calendar/ical/en.indian%23holiday%40group.v.calendar.google.com/public/basic.ics';

type Official = { date: string; name: string; type: 'Public holiday' | 'Observance' };
let icsCache: { at: number; list: Official[] } | null = null;

/** India's official holidays and observances from Google's public holiday calendar (free, no key). Cached 12 h. */
export async function officialHolidays(): Promise<Official[]> {
  if (icsCache && Date.now() - icsCache.at < 12 * 3600e3) return icsCache.list;
  const res = await fetch(ICS, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new BadRequestException('Could not load the official holiday list. Try again later.');
  const text = (await res.text()).replace(/\r?\n[ \t]/g, ''); // unfold long lines
  const list: Official[] = [];
  for (const block of text.split('BEGIN:VEVENT').slice(1)) {
    const d = /DTSTART;VALUE=DATE:(\d{4})(\d{2})(\d{2})/.exec(block);
    const s = /\nSUMMARY:(.*)/.exec(block);
    if (!d || !s) continue;
    const desc = /\nDESCRIPTION:(.*)/.exec(block)?.[1] || '';
    list.push({ date: `${d[1]}-${d[2]}-${d[3]}`, name: s[1].replace(/\\,/g, ',').replace(/\;/g, ';').trim(), type: desc.startsWith('Public holiday') ? 'Public holiday' : 'Observance' });
  }
  list.sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
  icsCache = { at: Date.now(), list };
  return list;
}

function clean(b: any, partial = false) {
  const d: any = {};
  if (!partial || b.title !== undefined) { if (!String(b.title || '').trim()) throw new BadRequestException('Give the event a name'); d.title = String(b.title).trim().slice(0, 120); }
  if (b.note !== undefined) d.note = String(b.note || '').trim().slice(0, 1000) || null;
  if (!partial || b.date !== undefined) { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) throw new BadRequestException('Choose the date'); d.date = dateOnly(b.date); }
  if (b.kind !== undefined) { if (!KINDS.includes(b.kind)) throw new BadRequestException('Unknown kind'); d.kind = b.kind; }
  if (b.popup !== undefined) d.popup = !!b.popup;
  Object.assign(d, greetingLook(b));
  if (b.remindAt !== undefined) {
    if (b.remindAt === null || b.remindAt === '') d.remindAt = null;
    else { const t = new Date(b.remindAt); if (isNaN(+t)) throw new BadRequestException('Invalid reminder time'); d.remindAt = t; }
    d.remindSent = false;
  }
  return d;
}

@Injectable()
export class EventReminders {
  private log = new Logger('Events');
  constructor(private prisma: PrismaService, private notify: NotificationsService) {}

  /** Every minute: send due reminders once to every active employee. */
  @Cron('* * * * *')
  async send(now = new Date()) {
    const due = await this.prisma.companyEvent.findMany({ where: { remindSent: false, remindAt: { lte: now, gte: new Date(+now - 24 * 3600e3) } } });
    if (!due.length) return 0;
    const emps = await this.prisma.employee.findMany({ where: { active: true }, select: { id: true } });
    for (const e of due) {
      // Claim first so a slow send never goes out twice.
      const claimed = await this.prisma.companyEvent.updateMany({ where: { id: e.id, remindSent: false }, data: { remindSent: true } });
      if (!claimed.count) continue;
      const icon = e.kind === 'CELEBRATION' ? '🎉 ' : e.kind === 'ANNOUNCEMENT' ? '📢 ' : '📅 ';
      for (const emp of emps) await this.notify.toEmployee(emp.id, 'event', icon + e.title, e.note || 'Today').catch(err => this.log.error(err.message));
    }
    return due.length;
  }
}

@Controller('events')
export class EventsController {
  constructor(private prisma: PrismaService) {}

  /** App: what is on today (holiday / events for the greeting pop-up) and what is coming up. */
  @Kind('employee') @Get('feed')
  async feed(@User() u: Principal) {
    const today = dateOnly(localParts(new Date(), TZ).date);
    const until = new Date(+today + 60 * 86400e3);
    const [holToday, evToday, upcoming, nextHolidays] = await Promise.all([
      this.prisma.holiday.findFirst({ where: { date: today } }),
      this.prisma.companyEvent.findMany({ where: { date: today }, orderBy: { createdAt: 'asc' } }),
      this.prisma.companyEvent.findMany({ where: { date: { gt: today, lte: until } }, orderBy: { date: 'asc' }, take: 10 }),
      this.prisma.holiday.findMany({ where: { date: { gt: today, lte: until } }, orderBy: { date: 'asc' }, take: 5 }),
    ]);
    // Their own birthday today (day and month).
    const me = await this.prisma.employee.findUnique({ where: { id: u.id }, select: { name: true, birthDate: true } });
    const b = me?.birthDate, birthday = b && b.getUTCMonth() === today.getUTCMonth() && b.getUTCDate() === today.getUTCDate() ? { name: me!.name.split(' ')[0] } : null;
    return { date: localParts(new Date(), TZ).date, holiday: holToday, events: evToday, upcoming, holidays: nextHolidays, birthday };
  }

  @Kind('admin') @Get()
  list(@Query('year') year?: string) {
    const y = +(year || new Date().getUTCFullYear());
    return this.prisma.companyEvent.findMany({ where: { date: { gte: new Date(Date.UTC(y, 0, 1)), lte: new Date(Date.UTC(y, 11, 31)) } }, orderBy: { date: 'asc' } });
  }

  @Kind('admin') @Post()
  async create(@User() u: Principal, @Body() b: any) {
    const e = await this.prisma.companyEvent.create({ data: clean(b) });
    audit(this.prisma, u, 'event.create', e.id, { title: e.title });
    return e;
  }

  @Kind('admin') @Patch(':id')
  async update(@User() u: Principal, @Param('id') id: string, @Body() b: any) {
    const e = await this.prisma.companyEvent.update({ where: { id }, data: clean(b, true) });
    audit(this.prisma, u, 'event.update', id, { title: e.title });
    return e;
  }

  @Kind('admin') @Delete(':id')
  async remove(@User() u: Principal, @Param('id') id: string) {
    await this.prisma.companyEvent.delete({ where: { id } });
    audit(this.prisma, u, 'event.delete', id);
    return { ok: true };
  }
}
