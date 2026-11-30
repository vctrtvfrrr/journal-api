import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { type OpenMeteo, OpenMeteoUnavailable } from "./open-meteo";
import { weatherCities, weatherCityFields } from "./weather.table";

const geocodingResponse = z.object({
  results: z
    .array(
      z.object({
        id: z.int32().positive(),
        name: z.string(),
        admin1: z.string().nullish(),
        country_code: z.string().regex(/^[A-Z]{2}$/),
        // Open-Meteo omits protobuf default values from JSON.
        latitude: z.number().min(-90).max(90).default(0),
        longitude: z.number().min(-180).max(180).default(0),
        timezone: z.string().refine(isTimeZone),
      }),
    )
    .default([]),
  error: z.literal(false).optional(),
});

export async function searchCities(db: BunSQLDatabase, provider: OpenMeteo, query: string) {
  const response = geocodingResponse.safeParse(await provider.get("geocoding", { name: query }));
  if (!response.success) throw new OpenMeteoUnavailable("Invalid Open-Meteo geocoding response.");

  const cities = new Map(
    response.data.results.map((result) => [
      result.id,
      {
        id: Bun.randomUUIDv7(),
        provider_id: result.id,
        name: result.name,
        region: result.admin1 || null,
        country_code: result.country_code,
        latitude: result.latitude,
        longitude: result.longitude,
        time_zone: result.timezone,
      },
    ]),
  );

  if (cities.size === 0) return [];

  // Lock overlapping results in the same order, then restore the provider's order.
  const saved = await db
    .insert(weatherCities)
    .values([...cities.values()].sort((a, b) => a.provider_id - b.provider_id))
    .onConflictDoUpdate({
      target: weatherCities.provider_id,
      set: {
        name: sql`excluded.name`,
        region: sql`excluded.region`,
        country_code: sql`excluded.country_code`,
        latitude: sql`excluded.latitude`,
        longitude: sql`excluded.longitude`,
        time_zone: sql`excluded.time_zone`,
      },
    })
    .returning({ providerId: weatherCities.provider_id, ...weatherCityFields });

  const rank = new Map([...cities.keys()].map((id, index) => [id, index]));
  return saved
    .sort((a, b) => rank.get(a.providerId)! - rank.get(b.providerId)!)
    .map(({ providerId: _providerId, ...city }) => city);
}

function isTimeZone(value: string) {
  if (/^[+-]/.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
