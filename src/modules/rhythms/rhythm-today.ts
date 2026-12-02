import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Clock } from "../../lib/clock";
import { listStays } from "../weather/weather-stays";
import { floorHour, HOUR_MS, localDate } from "../weather/zoned-time";

export async function rhythmToday(db: Pick<BunSQLDatabase, "select">, clock: Clock) {
  const now = clock.now().getTime();
  const hour = floorHour(now);
  const [stay] = await listStays(db, hour, hour + HOUR_MS);
  return localDate(now, stay?.city.time_zone ?? "UTC");
}
