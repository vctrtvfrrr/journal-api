import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { GoogleCalendarConfig } from "../../config";
import type { Clock } from "../../lib/clock";
import { type AccessTokens, accessTokens } from "./access-tokens";
import { type CalendarSync, calendarSync } from "./calendar-sync";
import { type GoogleCalendarClient, googleCalendarClient } from "./google-calendar";

export type AgendaDependencies = {
  clock: Clock;
  config?: GoogleCalendarConfig;
  google?: GoogleCalendarClient;
  accessTokens?: AccessTokens;
  sync: CalendarSync;
};

export function agendaDependencies(
  db: BunSQLDatabase,
  clock: Clock,
  config?: GoogleCalendarConfig,
  fetchGoogle?: (request: Request) => Promise<Response>,
): AgendaDependencies {
  const google = config && googleCalendarClient(config, clock, fetchGoogle);
  const deps = { clock, config, google, accessTokens: google && accessTokens(google, clock) };
  return { ...deps, sync: calendarSync(db, deps) };
}
