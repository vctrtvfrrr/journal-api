import { and, desc, eq, gt, gte, isNull, lt, or, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Clock } from "../../lib/clock";
import { weatherCities, weatherCityFields, weatherStays } from "./weather.table";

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

export function changeCity(db: BunSQLDatabase, clock: Clock, cityId: string) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${CITY_TIMELINE_LOCK_KEY})`);

    const [city] = await tx
      .select({ id: weatherCities.id })
      .from(weatherCities)
      .where(eq(weatherCities.id, cityId));
    if (!city) return;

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
