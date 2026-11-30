import { masterPasswordHash, trustedOrigins } from "./config";
import { connectDatabase } from "./db/client";
import { runMigrations } from "./db/migrate";
import { systemClock } from "./lib/clock";
import { openMeteoClient } from "./modules/weather/open-meteo";
import { scheduleWeatherCycles } from "./modules/weather/weather-cycle";
import { serve } from "./server";

const passwordHash = masterPasswordHash();
const origins = trustedOrigins();
const db = connectDatabase();
await runMigrations(db);
const weather = { clock: systemClock, openMeteo: openMeteoClient() };
serve(db, { passwordHash, trustedOrigins: origins, ...weather });
scheduleWeatherCycles(db, weather);
