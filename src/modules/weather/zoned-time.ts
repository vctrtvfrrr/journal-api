export const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function floorHour(ms: number) {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

export function ceilHour(ms: number) {
  return Math.ceil(ms / HOUR_MS) * HOUR_MS;
}

/** Midnight UTC of a `YYYY-MM-DD` date, or `undefined` when the date does not exist. */
export function utcMidnight(date: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return;
  const [year, month, day] = match.slice(1).map(Number) as [number, number, number];
  const midnight = new Date(0);
  midnight.setUTCFullYear(year, month - 1, day);
  return utcDate(midnight.getTime()) === date ? midnight.getTime() : undefined;
}

export function utcDate(ms: number) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function nextDate(date: string) {
  return utcDate(utcMidnight(date)! + DAY_MS);
}

export function localDate(ms: number, timeZone: string) {
  return utcDate(wallClock(ms, timeZone));
}

/** The first instant whose local date in the time zone is `date`. */
export function startOfLocalDay(date: string, timeZone: string) {
  const midnight = utcMidnight(date)!;
  // No time zone changes its offset twice within two days, so midnight is at one of these.
  const candidates = [midnight - DAY_MS, midnight + DAY_MS].map(
    (probe) => midnight - (wallClock(probe, timeZone) - probe),
  );
  const starts = candidates.filter((start) => localDate(start, timeZone) === date);
  return Math.min(...(starts.length > 0 ? starts : candidates));
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** The local wall-clock time of an instant, expressed as if it were UTC. */
function wallClock(ms: number, timeZone: string) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      era: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(ms).map(({ type, value }) => [type, value]),
  );
  const year = parts.era === "BC" ? 1 - Number(parts.year) : Number(parts.year);
  const wall = new Date(0);
  wall.setUTCFullYear(year, Number(parts.month) - 1, Number(parts.day));
  wall.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second));
  return wall.getTime() + (((ms % 1000) + 1000) % 1000);
}
