import { and, gte, lt } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Schema } from "../../http/json";
import type { Clock } from "../../lib/clock";
import { weatherHours } from "./weather.table";
import { listStays } from "./weather-stays";
import { floorHour, HOUR_MS, localDate, nextDate, previousDate, utcMidnight } from "./zoned-time";

type Stay = Awaited<ReturnType<typeof listStays>>[number];

const DAY_MS = 24 * HOUR_MS;
// UTC+14 is the earliest local midnight, so no hour before this has reached a date.
const MAX_AHEAD_OF_UTC = 14 * HOUR_MS;

/** Returns the Weather Day, or `undefined` when `date` is neither `today` nor an existing date. */
export async function weatherDay(
  db: BunSQLDatabase,
  clock: Clock,
  date: string,
): Promise<Schema<"WeatherDay"> | undefined> {
  const now = clock.now().getTime();
  const currentHour = floorHour(now);
  const resolved = date === "today" ? await today(db, currentHour) : date;
  const day = await dayBounds(db, currentHour, resolved);
  if (!day) return;
  const { stays, timeZone, start, end } = day;

  const weather = await db
    .select()
    .from(weatherHours)
    .where(and(gte(weatherHours.start, new Date(start)), lt(weatherHours.start, new Date(end))));
  const weatherByHour = new Map(weather.map((row) => [row.start.getTime(), row]));

  const hours: Schema<"WeatherHour">[] = [];
  for (let hour = start; hour < end; hour += HOUR_MS) {
    const city = cityAt(stays, hour)?.city ?? null;
    const row = weatherByHour.get(hour);
    const known = city && row?.city_id === city.id ? row : undefined;
    hours.push({
      start: iso(hour),
      end: iso(hour + HOUR_MS),
      city,
      status: city ? (known?.status ?? "pending") : null,
      values: known
        ? {
            temperature_c: known.temperature_c,
            apparent_temperature_c: known.apparent_temperature_c,
            weather_code: known.weather_code,
            precipitation_mm: known.precipitation_mm,
            precipitation_probability_pct: known.precipitation_probability_pct,
            wind_speed_kmh: known.wind_speed_kmh,
            relative_humidity_pct: known.relative_humidity_pct,
          }
        : null,
    });
  }

  return {
    date: resolved,
    time_zone: timeZone,
    start: iso(start),
    end: iso(end),
    current_hour: currentHour >= start && currentHour < end ? iso(currentHour) : null,
    hours,
  };
}

export async function todayBounds(db: BunSQLDatabase, now: number) {
  const currentHour = floorHour(now);
  return (await dayBounds(db, currentHour, await today(db, currentHour)))!;
}

async function dayBounds(db: BunSQLDatabase, currentHour: number, date: string) {
  const midnight = utcMidnight(date);
  if (midnight === undefined) return;

  const calendar = await hourCalendar(db, currentHour, midnight - DAY_MS, midnight + 2 * DAY_MS);
  const start = calendar.dayStart(date);
  return {
    stays: calendar.stays,
    timeZone: calendar.timeZoneAt(start),
    start,
    end: calendar.dayStart(nextDate(date)),
  };
}

async function today(db: BunSQLDatabase, currentHour: number) {
  const midnight = currentHour - (currentHour % DAY_MS);
  const calendar = await hourCalendar(
    db,
    currentHour,
    midnight - 2 * DAY_MS,
    midnight + 3 * DAY_MS,
  );
  let date = calendar.localDate(currentHour);
  while (calendar.dayStart(date) > currentHour) date = previousDate(date);
  while (calendar.dayStart(nextDate(date)) <= currentHour) date = nextDate(date);
  return date;
}

/**
 * Reads the local date of each hour in the time zone of its city. An hour without a city uses the
 * time zone of the city of the current hour, or UTC.
 */
async function hourCalendar(db: BunSQLDatabase, currentHour: number, from: number, to: number) {
  const [stays, [current]] = await Promise.all([
    listStays(db, from, to),
    listStays(db, currentHour, currentHour + HOUR_MS),
  ]);
  const fallback = current?.city.time_zone ?? "UTC";
  const timeZoneAt = (hour: number) => cityAt(stays, hour)?.city.time_zone ?? fallback;
  const localDateOf = (hour: number) => localDate(hour, timeZoneAt(hour));

  return {
    stays,
    timeZoneAt,
    localDate: localDateOf,
    /** The first hour whose local date is `date` or later. */
    dayStart(date: string) {
      const midnight = utcMidnight(date)!;
      let hour = midnight - MAX_AHEAD_OF_UTC;
      while (localDateOf(hour) < date) hour += HOUR_MS;
      return hour;
    },
  };
}

function cityAt(stays: Stay[], instant: number) {
  return stays.find(
    ({ start, end }) => start.getTime() <= instant && (end === null || instant < end.getTime()),
  );
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}
