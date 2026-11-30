import { sql } from "drizzle-orm";
import {
  check,
  doublePrecision,
  integer,
  pgTable,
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
    city_id: uuid()
      .notNull()
      .references(() => weatherCities.id),
  },
  (table) => [
    check(
      "weather_stays_start_full_hour",
      sql`date_trunc('hour', ${table.start}, 'UTC') = ${table.start}`,
    ),
  ],
);
