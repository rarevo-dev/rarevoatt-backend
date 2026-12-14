/** Office-local helpers. All timestamps are stored in UTC; dates are the office-local calendar day. */
export function localParts(d: Date, tz: string) {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: (+p.hour % 24) * 60 + +p.minute, dow };
}
export const hm = (s: string) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
export const dateOnly = (s: string) => new Date(s + 'T00:00:00Z');

export function haversineM(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371000, r = (x: number) => (x * Math.PI) / 180;
  const a = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** The UTC instant of an office-local date ("YYYY-MM-DD") plus minutes after midnight (may exceed 1440). */
export function zonedTime(date: string, minutes: number, tz: string) {
  const guess = new Date(Date.parse(date + 'T00:00:00Z') + minutes * 60e3);
  const l = localParts(guess, tz);
  const localAsUtc = Date.parse(l.date + 'T00:00:00Z') + l.minutes * 60e3;
  return new Date(+guess - (localAsUtc - +guess));
}
