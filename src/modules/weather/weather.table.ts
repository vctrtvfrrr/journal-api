import { sql } from "drizzle-orm";
import {
  check,
  doublePrecision,
  integer,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const weatherCities = pgTable("weather_cities", {
  id: uuid().primaryKey(),
  provider_id: integer().notNull().unique(),
  name: text().notNull(),
  region: text(),
  country_code: text().notNull(),
  latitude: doublePrecision().notNull(),
  longitude: doublePrecision().notNull(),
  time_zone: text().notNull(),
});

export const weatherCityFields = {
  id: weatherCities.id,
  name: weatherCities.name,
  region: weatherCities.region,
  country_code: weatherCities.country_code,
  latitude: weatherCities.latitude,
  longitude: weatherCities.longitude,
  time_zone: weatherCities.time_zone,
};

export const weatherStays = pgTable(
  "weather_stays",
  {
    start: timestamp({ withTimezone: true }).primaryKey(),
    // Null marks hours without a city between or after Stays, as a correction can leave them.
    city_id: uuid().references(() => weatherCities.id),
  },
  (table) => [
    check(
      "weather_stays_start_full_hour",
      sql`date_trunc('hour', ${table.start}, 'UTC') = ${table.start}`,
    ),
  ],
);

export const weatherHourStatus = pgEnum("weather_hour_status", ["forecast", "observed"]);

export const weatherHours = pgTable(
  "weather_hours",
  {
    start: timestamp({ withTimezone: true }).primaryKey(),
    city_id: uuid()
      .notNull()
      .references(() => weatherCities.id),
    status: weatherHourStatus().notNull(),
    temperature_c: doublePrecision(),
    apparent_temperature_c: doublePrecision(),
    weather_code: smallint(),
    precipitation_mm: doublePrecision(),
    precipitation_probability_pct: smallint(),
    wind_speed_kmh: doublePrecision(),
    relative_humidity_pct: smallint(),
  },
  (table) => [
    check(
      "weather_hours_start_full_hour",
      sql`date_trunc('hour', ${table.start}, 'UTC') = ${table.start}`,
    ),
  ],
);
