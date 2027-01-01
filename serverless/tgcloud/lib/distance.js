// Haversine distance over the bundled PLZ → lat/lon table (no routing API).
import { PLZ_DATA } from './plz-data.js';

const EARTH_RADIUS_KM = 6371;
const rad = (deg) => (deg * Math.PI) / 180;

export function haversineKm(lat1, lon1, lat2, lon2) {
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(a));
}

let table = null;

/** Map plz → [lat, lon], parsed once per isolate. */
export function plzTable() {
  if (!table) {
    table = new Map(PLZ_DATA.split(';').map((entry) => {
      const [plz, lat, lon] = entry.split(',');
      return [plz, [Number(lat), Number(lon)]];
    }));
  }
  return table;
}

export function plzDistanceKm(plzA, plzB, plzs = plzTable()) {
  const a = plzs.get(plzA);
  const b = plzs.get(plzB);
  return a && b ? haversineKm(a[0], a[1], b[0], b[1]) : null;
}
