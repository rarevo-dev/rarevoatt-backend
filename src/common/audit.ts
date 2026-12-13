import { PrismaService } from './prisma.service';
import { Principal } from './auth.guard';
export function audit(prisma: PrismaService, u: Principal | null, action: string, target?: string, meta?: any) {
  return prisma.auditLog.create({ data: { actor: u ? `${u.kind}:${u.id}` : 'system', adminId: u?.kind === 'admin' ? u.id : null, action, target, meta } });
}
