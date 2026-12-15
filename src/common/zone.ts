import { haversineM } from './time';

/** Office area: a circle (centre + radius) or a rectangle drawn on the building (metres from the centre to each side, rotated). */
export interface Zone {
  latitude: number; longitude: number; radiusM: number;
  shape?: string | null; northM?: number | null; southM?: number | null; eastM?: number | null; westM?: number | null; rotationDeg?: number | null;
}

const isSquare = (z: Zone) => z.shape === 'SQUARE' && z.northM != null && z.southM != null && z.eastM != null && z.westM != null;

/** Position relative to the centre in metres (x east, y north), turned into the rectangle's own axes. */
function local(z: Zone, lat: number, lng: number) {
  const y = (lat - z.latitude) * 111320;
  const x = (lng - z.longitude) * 111320 * Math.cos((z.latitude * Math.PI) / 180);
  const r = (-(z.rotationDeg || 0) * Math.PI) / 180;
  return { x: x * Math.cos(r) - y * Math.sin(r), y: x * Math.sin(r) + y * Math.cos(r) };
}

/** Metres outside the office area (0 = inside). */
export function outsideBy(z: Zone, lat: number, lng: number) {
  if (!isSquare(z)) return Math.max(0, haversineM(lat, lng, z.latitude, z.longitude) - z.radiusM);
  const p = local(z, lat, lng);
  const dx = p.x > z.eastM! ? p.x - z.eastM! : p.x < -z.westM! ? -z.westM! - p.x : 0;
  const dy = p.y > z.northM! ? p.y - z.northM! : p.y < -z.southM! ? -z.southM! - p.y : 0;
  return Math.hypot(dx, dy);
}

export const inZone = (z: Zone, lat: number, lng: number, slackM = 0) => outsideBy(z, lat, lng) <= slackM;

/** Radius of a circle that covers the whole rectangle (for the phone's background geofence). */
export function coverRadius(b: { shape?: string; northM?: number; southM?: number; eastM?: number; westM?: number; radiusM?: number }) {
  if (b.shape !== 'SQUARE') return Math.round(b.radiusM || 150);
  return Math.ceil(Math.max(Math.hypot(b.northM!, b.eastM!), Math.hypot(b.northM!, b.westM!), Math.hypot(b.southM!, b.eastM!), Math.hypot(b.southM!, b.westM!)));
}

/** What the app needs to check the area itself. */
export const zoneForApp = (z?: Zone | null) => z && {
  latitude: z.latitude, longitude: z.longitude, radiusM: z.radiusM,
  shape: isSquare(z) ? 'SQUARE' : 'CIRCLE', northM: z.northM, southM: z.southM, eastM: z.eastM, westM: z.westM, rotationDeg: z.rotationDeg || 0,
};
