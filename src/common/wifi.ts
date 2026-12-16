import { Request } from 'express';

/** Router ID as aa:bb:cc:dd:ee:ff (Android may send upper case or dashes). Placeholder IDs count as none. */
export function normBssid(v: any): string | null {
  const s = String(v ?? '').trim().toLowerCase().replace(/-/g, ':');
  if (!/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(s) || s === '02:00:00:00:00:00' || s === '00:00:00:00:00:00') return null;
  return s;
}

/** The caller's public IP. main.ts trusts the Caddy proxy, so req.ip is the real client address. */
export function clientIp(req: Request): string | null {
  const ip = (req.ip || '').replace(/^::ffff:/, '');
  return ip || null;
}

export interface OfficeWifiRow { bssid: string | null; publicIp: string | null }

/**
 * Same router: identical ID, or the same first 5 parts. One router has a separate ID per band (2.4 / 5 GHz)
 * and per mesh unit, usually differing only in the last part.
 */
export const sameRouter = (a: string, b: string) => a === b || a.slice(0, 14) === b.slice(0, 14);

/**
 * Is the phone on office WiFi? "bssid" = the app reported a known router; "ip" = the request came from the office internet.
 * The IP is only trusted for requests sent live: an offline punch is sent later, from wherever the phone is then.
 */
export function wifiMatch(wifis: OfficeWifiRow[], inp: { bssid?: string | null; ip?: string | null; offline?: boolean }): 'bssid' | 'ip' | null {
  const b = normBssid(inp.bssid);
  if (b && wifis.some(w => { const k = normBssid(w.bssid); return !!k && sameRouter(k, b); })) return 'bssid';
  if (!inp.offline && inp.ip && wifis.some(w => w.publicIp && w.publicIp.trim() === inp.ip)) return 'ip';
  return null;
}
