// Sunrise and sunset (NOAA solar position approximation, accurate to about a minute at
// Baton Rouge's latitude). Used for daylight-only challenges.
import type { LatLng } from './geo';

const RAD = Math.PI / 180;
const DAY_MS = 86_400_000;

function dayOfYear(date: Date): number {
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  return Math.floor((date.getTime() - start) / DAY_MS) + 1;
}

/**
 * Sunrise and sunset (as UTC epoch ms) for the UTC calendar day of `date`, or null at
 * latitudes with polar day or night.
 */
export function sunTimes(date: Date, at: LatLng): { sunrise: number; sunset: number } | null {
  const n = dayOfYear(date);
  const gamma = ((2 * Math.PI) / 365) * (n - 1);
  const eqTime =
    229.18 *
    (0.000075 +
      0.001868 * Math.cos(gamma) -
      0.032077 * Math.sin(gamma) -
      0.014615 * Math.cos(2 * gamma) -
      0.040849 * Math.sin(2 * gamma));
  const decl =
    0.006918 -
    0.399912 * Math.cos(gamma) +
    0.070257 * Math.sin(gamma) -
    0.006758 * Math.cos(2 * gamma) +
    0.000907 * Math.sin(2 * gamma) -
    0.002697 * Math.cos(3 * gamma) +
    0.00148 * Math.sin(3 * gamma);
  const lat = at.lat * RAD;
  const cosHa =
    Math.cos(90.833 * RAD) / (Math.cos(lat) * Math.cos(decl)) - Math.tan(lat) * Math.tan(decl);
  if (cosHa < -1 || cosHa > 1) return null;
  const ha = Math.acos(cosHa) / RAD;
  const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const minutes = (m: number) => midnight + m * 60_000;
  return {
    sunrise: minutes(720 - 4 * (at.lng + ha) - eqTime),
    sunset: minutes(720 - 4 * (at.lng - ha) - eqTime),
  };
}

/** Whether the sun is up at `at` at time `nowMs`. */
export function isDaylight(nowMs: number, at: LatLng): boolean {
  // Local afternoon/evening in the Americas falls on the next UTC day, so check the
  // solar day on both sides of now.
  for (const offset of [-1, 0, 1]) {
    const t = sunTimes(new Date(nowMs + offset * DAY_MS), at);
    if (t && nowMs >= t.sunrise && nowMs < t.sunset) return true;
  }
  return false;
}
