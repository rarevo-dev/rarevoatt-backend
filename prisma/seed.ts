import { PrismaClient } from '@prisma/client';
import * as bcrypt from 'bcryptjs';
const prisma = new PrismaClient();
(async () => {
  const email = (process.env.ADMIN_EMAIL || 'admin@rarevo.com').toLowerCase();
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) throw new Error('Set ADMIN_PASSWORD');
  await prisma.admin.upsert({ where: { email }, update: {}, create: { name: 'Super Admin', email, role: 'SUPER_ADMIN', passwordHash: await bcrypt.hash(pw, 12) } });
  for (const name of ['Casual Leave', 'Sick Leave', 'Earned Leave']) await prisma.leaveType.upsert({ where: { name }, update: {}, create: { name } });
  if (!(await prisma.shift.count())) await prisma.shift.create({ data: { name: 'General (9:30-18:30)' } });
  console.log('Seeded admin', email);
})().finally(() => prisma.$disconnect());
