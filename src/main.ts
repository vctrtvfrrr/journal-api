import { googleCalendarConfig, masterPasswordHash, trustedOrigins } from "./config";
import { connectDatabase } from "./db/client";
import { runMigrations } from "./db/migrate";
import { systemClock } from "./lib/clock";
import { agendaDependencies } from "./modules/agenda/connection";
import { openMeteoClient } from "./modules/weather/open-meteo";
import { scheduleWeatherCycles } from "./modules/weather/weather-cycle";
import { serve } from "./server";

const passwordHash = masterPasswordHash();
const origins = trustedOrigins();
const agenda = agendaDependencies(systemClock, googleCalendarConfig());
const db = connectDatabase();
await runMigrations(db);
const weather = { clock: systemClock, openMeteo: openMeteoClient() };
serve(db, { passwordHash, trustedOrigins: origins, agenda, ...weather });
scheduleWeatherCycles(db, weather);
