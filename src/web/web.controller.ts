import { BadRequestException, Body, Controller, Get, Injectable, Post } from '@nestjs/common';
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { Kind, Principal, Public, User } from '../common/auth.guard';
import { PrismaService } from '../common/prisma.service';

/** Where the web app runs, for Face ID / Touch ID (WebAuthn). Taken from CORS_ORIGIN, e.g. https://att.rarevoindia.com */
function rp() {
  const origins = (process.env.WEBAUTHN_ORIGIN || process.env.CORS_ORIGIN || 'http://localhost:3000').split(',').map(s => s.trim()).filter(Boolean);
  return { origins, id: process.env.WEBAUTHN_RP_ID || new URL(origins[0]).hostname };
}

/**
 * Face ID / Touch ID / fingerprint for the web app (iPhone). The phone keeps a passkey for this device;
 * the server checks its signature on every check-in, so it can't be faked by sending "biometric".
 */
@Injectable()
export class WebAuthnService {
  constructor(private prisma: PrismaService) {}

  async device(u: Principal) {
    if (u.kind !== 'employee' || !u.deviceId) throw new BadRequestException('Log in again on this device');
    const d = await this.prisma.deviceRegistration.findUnique({ where: { employeeId_deviceId: { employeeId: u.id, deviceId: u.deviceId } }, include: { employee: true } });
    if (!d) throw new BadRequestException('Log in again on this device');
    return d;
  }

  async registerOptions(u: Principal) {
    const d = await this.device(u);
    const o = await generateRegistrationOptions({
      rpName: 'RarevoAtt', rpID: rp().id, userName: d.employee.employeeCode, userDisplayName: d.employee.name,
      attestationType: 'none', authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
    });
    await this.prisma.deviceRegistration.update({ where: { id: d.id }, data: { challenge: o.challenge } });
    return o;
  }

  async register(u: Principal, response: any) {
    const d = await this.device(u);
    if (!d.challenge) throw new BadRequestException('Start again');
    const v = await verifyRegistrationResponse({ response, expectedChallenge: d.challenge, expectedOrigin: rp().origins, expectedRPID: rp().id, requireUserVerification: true }).catch(e => { throw new BadRequestException(e.message); });
    if (!v.verified || !v.registrationInfo) throw new BadRequestException('Face ID / fingerprint setup failed');
    const c = v.registrationInfo.credential;
    await this.prisma.deviceRegistration.update({ where: { id: d.id }, data: { credId: c.id, credKey: Buffer.from(c.publicKey), credCounter: c.counter, challenge: null } });
    return { ok: true };
  }

  async authOptions(u: Principal) {
    const d = await this.device(u);
    if (!d.credId) throw new BadRequestException('Set up Face ID / fingerprint first');
    const o = await generateAuthenticationOptions({ rpID: rp().id, allowCredentials: [{ id: d.credId }], userVerification: 'required' });
    await this.prisma.deviceRegistration.update({ where: { id: d.id }, data: { challenge: o.challenge } });
    return o;
  }

  /** Verifies a Face ID / fingerprint confirmation made for the current challenge. Single use. */
  async verify(u: Principal, response: any) {
    const d = await this.device(u);
    if (!d.credId || !d.credKey || !d.challenge) throw new BadRequestException('Confirm with Face ID / fingerprint again');
    const v = await verifyAuthenticationResponse({
      response, expectedChallenge: d.challenge, expectedOrigin: rp().origins, expectedRPID: rp().id, requireUserVerification: true,
      credential: { id: d.credId, publicKey: new Uint8Array(d.credKey), counter: d.credCounter },
    }).catch(e => { throw new BadRequestException(e.message); });
    await this.prisma.deviceRegistration.update({ where: { id: d.id }, data: { challenge: null, ...(v.verified ? { credCounter: v.authenticationInfo.newCounter } : {}) } });
    if (!v.verified) throw new BadRequestException('Face ID / fingerprint not confirmed');
  }
}

@Controller()
export class WebController {
  constructor(private prisma: PrismaService, private webauthn: WebAuthnService) {}

  /** Public key the web app needs to subscribe to push notifications. */
  @Public() @Get('web/push-key')
  pushKey() { return { key: process.env.VAPID_PUBLIC_KEY || null }; }

  @Kind('employee') @Post('me/push')
  async push(@User() u: Principal, @Body() b: { subscription: any }) {
    const d = await this.webauthn.device(u);
    if (!b?.subscription?.endpoint) throw new BadRequestException('subscription required');
    await this.prisma.deviceRegistration.update({ where: { id: d.id }, data: { pushSub: b.subscription } });
    return { ok: true };
  }

  @Kind('employee') @Get('me/webauthn')
  async status(@User() u: Principal) { const d = await this.webauthn.device(u); return { setUp: !!d.credId }; }
  @Kind('employee') @Post('me/webauthn/register-options') regOpts(@User() u: Principal) { return this.webauthn.registerOptions(u); }
  @Kind('employee') @Post('me/webauthn/register') reg(@User() u: Principal, @Body() b: { response: any }) { return this.webauthn.register(u, b?.response); }
  @Kind('employee') @Post('me/webauthn/auth-options') authOpts(@User() u: Principal) { return this.webauthn.authOptions(u); }
}
