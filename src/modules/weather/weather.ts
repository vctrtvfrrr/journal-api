import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Clock } from "../../lib/clock";
import type { OpenMeteo } from "./open-meteo";

export interface WeatherDependencies {
  clock: Clock;
  openMeteo: OpenMeteo;
}

export function weatherRoutes(_db: BunSQLDatabase, _dependencies: WeatherDependencies) {
  return {};
}

export async function runWeatherCycle(_db: BunSQLDatabase, _dependencies: WeatherDependencies) {}
