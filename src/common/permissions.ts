/** Dashboard sections an admin role can be given. "edit" includes "view". */
export const SECTIONS = [
  { key: 'employees', label: 'Employees & departments' },
  { key: 'attendance', label: 'Live attendance, records & calendar' },
  { key: 'leave', label: 'Leave & holidays' },
  { key: 'visits', label: 'Client visits' },
  { key: 'shifts', label: 'Shifts & working hours' },
  { key: 'offices', label: 'Office locations' },
  { key: 'reports', label: 'Reports & exports' },
  { key: 'devices', label: 'Employee devices & logins' },
  { key: 'settings', label: 'Settings & app releases' },
] as const;
export const ALL_PERMS: string[] = SECTIONS.flatMap(s => [`${s.key}:view`, `${s.key}:edit`]);

/** Built-in roles: Admin and HR keep full access to everything except Account Management (super admin only). */
export function permsFor(role: string, custom?: { permissions: string[] } | null): string[] | null {
  if (role === 'SUPER_ADMIN') return null; // everything
  if (custom) return custom.permissions.filter(p => ALL_PERMS.includes(p));
  return ALL_PERMS;
}

/** Which section an admin API path belongs to (path without the /api prefix). null = open to every admin. */
export function sectionOf(path: string, method: string): string | null {
  const p = path.split('?')[0].replace(/^\/api/, '').replace(/\/+$/, '');
  const get = method === 'GET';
  if (/^\/(auth|notifications|app|me|health)(\/|$)/.test(p)) return null;
  if (get && /^\/(departments|offices|shifts|leave\/types|leave\/holidays|admin\/settings)$/.test(p)) return null; // pick-lists used across pages
  if (get && /^\/reports\/overview/.test(p)) return null;
  if (/^\/employees\/[^/]+\/devices/.test(p) || /^\/(devices|device-events|device-requests)(\/|$)/.test(p)) return 'devices';
  if (/^\/(employees|departments)(\/|$)/.test(p)) return 'employees';
  if (/^\/attendance(\/|$)/.test(p)) return 'attendance';
  if (/^\/leave(\/|$)/.test(p)) return 'leave';
  if (/^\/visits(\/|$)/.test(p)) return 'visits';
  if (/^\/shifts(\/|$)/.test(p)) return 'shifts';
  if (/^\/offices(\/|$)/.test(p)) return 'offices';
  if (/^\/reports(\/|$)/.test(p)) return 'reports';
  if (/^\/admin\/(settings|releases)(\/|$)/.test(p)) return 'settings';
  if (/^\/admin\/(accounts|roles|audit|sessions)(\/|$)/.test(p)) return 'accounts';
  return null;
}

export function allowed(perms: string[] | null, section: string, method: string) {
  if (perms === null) return true;
  if (section === 'accounts') return false;
  const edit = method !== 'GET';
  return perms.includes(`${section}:edit`) || (!edit && perms.includes(`${section}:view`));
}

/** Short device name from a browser user agent, e.g. "Chrome on Windows". */
export function uaLabel(ua?: string | null) {
  if (!ua) return 'Unknown device';
  const b = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /SamsungBrowser/.test(ua) ? 'Samsung Internet' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const o = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Unknown OS';
  return `${b} on ${o}`;
}
