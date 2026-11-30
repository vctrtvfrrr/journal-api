import { and, desc, eq, gt, gte, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Clock } from "../../lib/clock";
import { weatherCities, weatherCityFields, weatherHours, weatherStays } from "./weather.table";

const HOUR_MS = 60 * 60 * 1000;
const CITY_TIMELINE_LOCK_KEY = 0x73746179;

export function listStays(db: Pick<BunSQLDatabase, "select">, fromMs?: number, toMs?: number) {
  const timeline = db
    .select({
      start: weatherStays.start,
      end: sql<Date | null>`lead(${weatherStays.start}) over (order by ${weatherStays.start})`
        .mapWith(weatherStays.start)
        .as("end"),
      cityId: weatherStays.city_id,
    })
    .from(weatherStays)
    .as("timeline");

  return db
    .select({ city: weatherCityFields, start: timeline.start, end: timeline.end })
    .from(timeline)
    .innerJoin(weatherCities, eq(weatherCities.id, timeline.cityId))
    .where(
      and(
        fromMs === undefined
          ? undefined
          : or(isNull(timeline.end), gt(timeline.end, sql`to_timestamp(${fromMs / 1000})`)),
        toMs === undefined ? undefined : lt(timeline.start, sql`to_timestamp(${toMs / 1000})`),
      ),
    )
    .orderBy(timeline.start);
}

type Transaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

/**
 * Runs `edit` with the City Timeline locked, or returns `undefined` when the city is not in the
 * catalog.
 */
function editTimeline<T>(
  db: BunSQLDatabase,
  cityId: string,
  edit: (tx: Transaction, city: { id: string }) => Promise<T>,
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${CITY_TIMELINE_LOCK_KEY})`);

    const [city] = await tx
      .select({ id: weatherCities.id })
      .from(weatherCities)
      .where(eq(weatherCities.id, cityId));
    return city && edit(tx, city);
  });
}

export function changeCity(db: BunSQLDatabase, clock: Clock, cityId: string) {
  return editTimeline(db, cityId, async (tx, city) => {
    const currentHour = new Date(Math.floor(clock.now().getTime() / HOUR_MS) * HOUR_MS);
    const nextHour = new Date(currentHour.getTime() + HOUR_MS);
    const [current] = await tx
      .select({ cityId: weatherStays.city_id })
      .from(weatherStays)
      .where(lt(weatherStays.start, nextHour))
      .orderBy(desc(weatherStays.start))
      .limit(1);

    await tx.delete(weatherStays).where(gte(weatherStays.start, nextHour));
    if (current?.cityId !== city.id) {
      await tx.insert(weatherStays).values({ start: nextHour, city_id: city.id });
    }

    return listStays(tx, currentHour.getTime());
  });
}

/**
 * Assigns the city to the hours in `[from, to)`. The Stay that covered `to` resumes there, so
 * the hours after the range keep their city, and the weather of every hour whose city changes
 * becomes pending.
 */
export function correctCity(db: BunSQLDatabase, cityId: string, from: Date, to: Date) {
  return editTimeline(db, cityId, async (tx, city) => {
    const [resumed] = await tx
      .select({ cityId: weatherStays.city_id })
      .from(weatherStays)
      .where(lte(weatherStays.start, to))
      .orderBy(desc(weatherStays.start))
      .limit(1);

    await tx
      .delete(weatherStays)
      .where(and(gte(weatherStays.start, from), lt(weatherStays.start, to)));
    await tx
      .insert(weatherStays)
      .values({ start: to, city_id: resumed?.cityId ?? null })
      .onConflictDoNothing();
    await tx.insert(weatherStays).values({ start: from, city_id: city.id });
    await normalizeTimeline(tx);

    await tx
      .delete(weatherHours)
      .where(
        and(
          gte(weatherHours.start, from),
          lt(weatherHours.start, to),
          ne(weatherHours.city_id, city.id),
        ),
      );

    return listStays(tx, from.getTime(), to.getTime());
  });
}

/** Drops the Stays without a city before the first city, and merges consecutive equal cities. */
async function normalizeTimeline(tx: Transaction) {
  await tx.execute(sql`
    delete from weather_stays where start in (
      select start from (
        select
          start,
          city_id,
          lag(city_id) over timeline as previous_city_id,
          row_number() over timeline as position,
          min(start) filter (where city_id is not null) over () as first_city_start
        from weather_stays
        window timeline as (order by start)
      ) stays
      where start < first_city_start
        or (position > 1 and previous_city_id is not distinct from city_id)
    )
  `);
}
