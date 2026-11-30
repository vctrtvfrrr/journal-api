import { and, gte, lt } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Schema } from "../../http/json";
import type { Clock } from "../../lib/clock";
import { weatherHours } from "./weather.table";
import { listStays } from "./weather-stays";
import {
  ceilHour,
  floorHour,
  HOUR_MS,
  localDate,
  nextDate,
  startOfLocalDay,
  utcMidnight,
} from "./zoned-time";

type Stay = Awaited<ReturnType<typeof listStays>>[number];

const DAY_MS = 24 * HOUR_MS;

/** Returns the day, or `undefined` when `date` is neither `today` nor an existing date. */
export async function weatherDay(
  db: BunSQLDatabase,
  clock: Clock,
  date: string,
): Promise<Schema<"WeatherDay"> | undefined> {
  const now = clock.now().getTime();
  const currentHour = floorHour(now);
  const resolved = date === "today" ? await today(db, now) : date;
  const day = await dayBounds(db, resolved);
  if (!day) return;
  const { stays, timeZone, start, firstHour, end } = day;

  const weather = await db
    .select()
    .from(weatherHours)
    .where(
      and(gte(weatherHours.start, new Date(firstHour)), lt(weatherHours.start, new Date(end))),
    );
  const weatherByHour = new Map(weather.map((row) => [row.start.getTime(), row]));

  const hours: Schema<"WeatherHour">[] = [];
  for (let hour = firstHour; hour < end; hour += HOUR_MS) {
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
    current_hour: currentHour >= firstHour && currentHour < end ? iso(currentHour) : null,
    hours,
  };
}

export async function todayBounds(db: BunSQLDatabase, now: number) {
  return (await dayBounds(db, await today(db, now)))!;
}

/**
 * A day holds the UTC hours that start within it, so a time zone with a fractional offset still
 * gives every hour to exactly one day.
 */
async function dayBounds(db: BunSQLDatabase, date: string) {
  const probe = utcMidnight(date);
  if (probe === undefined) return;

  const stays = await listStays(db, probe - 2 * DAY_MS, probe + 3 * DAY_MS);
  const timeZone = dayTimeZone(stays, date);
  const start = startOfLocalDay(date, timeZone);
  return {
    stays,
    timeZone,
    start,
    firstHour: ceilHour(start),
    end: startOfLocalDay(nextDate(date), timeZone),
  };
}

async function today(db: BunSQLDatabase, now: number) {
  const currentHour = floorHour(now);
  const [stay] = await listStays(db, currentHour, currentHour + HOUR_MS);
  return localDate(now, stay?.city.time_zone ?? "UTC");
}

/**
 * The time zone of the city whose Stay covers the local midnight that starts the day in that
 * same time zone. When several do, the earliest midnight wins.
 */
function dayTimeZone(stays: Stay[], date: string) {
  const timeZones = new Set(["UTC", ...stays.map(({ city }) => city.time_zone)]);
  const matches = [...timeZones]
    .map((timeZone) => ({ timeZone, midnight: startOfLocalDay(date, timeZone) }))
    .filter(
      ({ timeZone, midnight }) => (cityAt(stays, midnight)?.city.time_zone ?? "UTC") === timeZone,
    )
    .sort((a, b) => a.midnight - b.midnight);
  return matches[0]?.timeZone ?? "UTC";
}

function cityAt(stays: Stay[], instant: number) {
  return stays.find(
    ({ start, end }) => start.getTime() <= instant && (end === null || instant < end.getTime()),
  );
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}
