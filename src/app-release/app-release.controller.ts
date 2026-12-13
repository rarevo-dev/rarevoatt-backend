import { BadRequestException, Body, Controller, Get, NotFoundException, Post, Query, Res, UploadedFile, UseInterceptors, UnauthorizedException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { promises as fs } from 'fs';
import * as path from 'path';
import { Platform } from '@prisma/client';
import { PrismaService } from '../common/prisma.service';
import { Kind, Public } from '../common/auth.guard';
import { UPLOAD_DIR } from '../attendance/attendance.service';

/**
 * App update channel.
 *  GET  /app/latest?platform=ANDROID&build=12  -> mobile update popup check
 *  GET  /app/download/android                  -> latest APK (public download page)
 *  POST /app/releases                          -> upload new APK (admin or CI with RELEASE_TOKEN)
 */
@Controller('app')
export class AppReleaseController {
  constructor(private prisma: PrismaService) {}

  @Public() @Get('latest')
  async latest(@Query('platform') platform: Platform = 'ANDROID', @Query('build') build?: string) {
    const r = await this.prisma.appRelease.findFirst({ where: { platform }, orderBy: { buildNumber: 'desc' } });
    if (!r) return { updateAvailable: false };
    const cur = +(build || 0);
    // Mandatory if any newer release is mandatory
    const mandatory = !!(await this.prisma.appRelease.findFirst({ where: { platform, buildNumber: { gt: cur }, mandatory: true } }));
    const base = process.env.PUBLIC_API_URL || '';
    return {
      updateAvailable: r.buildNumber > cur, mandatory, version: r.version, buildNumber: r.buildNumber, notes: r.notes,
      downloadUrl: platform === 'ANDROID' ? `${base}/app/download/android` : r.storeUrl, releasedAt: r.createdAt,
    };
  }

  @Public() @Get('releases')
  releases() { return this.prisma.appRelease.findMany({ orderBy: { createdAt: 'desc' }, take: 20, select: { id: true, platform: true, version: true, buildNumber: true, notes: true, mandatory: true, storeUrl: true, createdAt: true } }); }

  @Public() @Get('download/android')
  async download(@Res() res: Response) {
    const r = await this.prisma.appRelease.findFirst({ where: { platform: 'ANDROID', filePath: { not: null } }, orderBy: { buildNumber: 'desc' } });
    if (!r) throw new NotFoundException('No Android release yet');
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', `attachment; filename="RarevoAtt-${r.version}.apk"`);
    res.sendFile(path.join(UPLOAD_DIR, r.filePath!));
  }

  /** Upload from CI: header x-release-token must equal RELEASE_TOKEN env. */
  @Public() @Post('releases/ci') @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 200 * 1024 * 1024 } }))
  async ciUpload(@UploadedFile() file: Express.Multer.File, @Body() b: any) {
    const token = process.env.RELEASE_TOKEN;
    if (!token || b.token !== token) throw new UnauthorizedException();
    return saveRelease(this.prisma, file, b);
  }
}

export async function saveRelease(prisma: PrismaService, file: Express.Multer.File | undefined, b: any) {
  const platform: Platform = b.platform === 'IOS' ? 'IOS' : 'ANDROID';
  if (!b.version || !b.buildNumber) throw new BadRequestException('version and buildNumber are required');
  let filePath: string | null = null;
  if (platform === 'ANDROID') {
    if (!file) throw new BadRequestException('APK file is required');
    filePath = path.join('releases', `rarevoatt-${b.version}-${b.buildNumber}.apk`);
    await fs.mkdir(path.join(UPLOAD_DIR, 'releases'), { recursive: true });
    await fs.writeFile(path.join(UPLOAD_DIR, filePath), file.buffer);
  }
  return prisma.appRelease.upsert({
    where: { platform_buildNumber: { platform, buildNumber: +b.buildNumber } },
    create: { platform, version: b.version, buildNumber: +b.buildNumber, filePath, storeUrl: b.storeUrl || null, notes: b.notes || null, mandatory: b.mandatory === 'true' || b.mandatory === true },
    update: { version: b.version, filePath: filePath ?? undefined, storeUrl: b.storeUrl || undefined, notes: b.notes || undefined, mandatory: b.mandatory === 'true' || b.mandatory === true },
  });
}

@Kind('admin') @Controller('admin/releases')
export class AdminReleaseController {
  constructor(private prisma: PrismaService) {}
  @Post() @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 200 * 1024 * 1024 } }))
  upload(@UploadedFile() file: Express.Multer.File, @Body() b: any) { return saveRelease(this.prisma, file, b); }
}
