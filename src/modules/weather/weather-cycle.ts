import { type SQL, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import type { Clock } from "../../lib/clock";
import { type OpenMeteo, OpenMeteoUnavailable } from "./open-meteo";
import { todayBounds } from "./weather-day";
import { floorHour, HOUR_MS, nextDate, utcDate, utcMidnight } from "./zoned-time";

const VARIABLES = [
  "temperature_2m",
  "apparent_temperature",
  "weather_code",
  "precipitation",
  "wind_speed_10m",
  "relative_humidity_2m",
] as const;
const FORECAST_ONLY = "precipitation_probability";

// The archive serves at most two weeks of one location per request on the free plan.
const ARCHIVE_DAYS_PER_REQUEST = 14;
const CONSOLIDATION_DELAY_MS = 12 * HOUR_MS;

type Status = "forecast" | "observed";

interface CityHours {
  cityId: string;
  latitude: number;
  longitude: number;
  hours: number[];
}

interface Sample {
  temperature_2m: number | null;
  apparent_temperature: number | null;
  weather_code: number | null;
  precipitation: number | null;
  wind_speed_10m: number | null;
  relative_humidity_2m: number | null;
  precipitation_probability: number | null;
}

const series = <T extends z.ZodType>(value: T) => z.array(value.nullable());
const percent = z.number().min(0).max(100);
const hourlyResponse = z.object({
  hourly: z.object({
    time: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:00$/)),
    temperature_2m: series(z.number()),
    apparent_temperature: series(z.number()),
    weather_code: series(z.int().min(0).max(99)),
    precipitation: series(z.number().min(0)),
    wind_speed_10m: series(z.number().min(0)),
    relative_humidity_2m: series(percent),
    precipitation_probability: series(percent).optional(),
  }),
});

/**
 * Consolidates every hour with a city that ended at least 12 hours ago and is not Observed
 * Weather yet, then forecasts the rest of today and any earlier hour still without weather.
 * Every write is an idempotent upsert, so a failed fetch is simply retried by the next cycle.
 */
export async function runWeatherCycle(
  db: BunSQLDatabase,
  { clock, openMeteo }: { clock: Clock; openMeteo: OpenMeteo },
) {
  const now = clock.now().getTime();
  const currentHour = floorHour(now);
  const consolidatedBefore = floorHour(now - CONSOLIDATION_DELAY_MS - HOUR_MS) + HOUR_MS;

  for (const city of await cityHours(
    db,
    undefined,
    consolidatedBefore,
    sql`w.status is distinct from 'observed'`,
  )) {
    const samples = await archiveSamples(openMeteo, city);
    await save(db, "observed", city, samples);
  }

  const today = await todayBounds(db, now);
  for (const city of await cityHours(
    db,
    consolidatedBefore,
    today.end,
    sql`(h.start >= ${new Date(currentHour)} or w.start is null)`,
  )) {
    const samples = await forecastSamples(openMeteo, city);
    await save(db, "forecast", city, samples);
  }
}

export function scheduleWeatherCycles(
  db: BunSQLDatabase,
  dependencies: { clock: Clock; openMeteo: OpenMeteo },
) {
  // Run one minute past each full hour, after the 12-hour boundary of the hour that just ended.
  const untilNextRun = () => HOUR_MS - (dependencies.clock.now().getTime() % HOUR_MS) + 60_000;
  const run = async () => {
    try {
      await runWeatherCycle(db, dependencies);
    } catch (error) {
      console.error(error);
    } finally {
      setTimeout(run, untilNextRun());
    }
  };
  void run();
}

/** The hours in `[from, to)` with a city that match `condition`, grouped by city. */
async function cityHours(
  db: BunSQLDatabase,
  from: number | undefined,
  to: number,
  condition: SQL,
): Promise<CityHours[]> {
  const toTimestamp = new Date(to);
  const rows = await db.execute<{
    city_id: string;
    latitude: number;
    longitude: number;
    start: Date | string;
  }>(sql`
    with timeline as (
      select start, lead(start) over (order by start) as "end", city_id from weather_stays
    )
    select t.city_id, c.latitude, c.longitude, h.start
    from timeline t
    join weather_cities c on c.id = t.city_id
    cross join lateral generate_series(
      ${from === undefined ? sql`t.start` : sql`greatest(t.start, ${new Date(from)})`},
      least(coalesce(t."end", ${toTimestamp}), ${toTimestamp}) - interval '1 hour',
      interval '1 hour'
    ) as h(start)
    left join weather_hours w on w.start = h.start and w.city_id = t.city_id
    where ${condition}
    order by t.city_id, h.start
  `);

  const cities = new Map<string, CityHours>();
  for (const row of rows) {
    let city = cities.get(row.city_id);
    if (!city) {
      city = { cityId: row.city_id, latitude: row.latitude, longitude: row.longitude, hours: [] };
      cities.set(row.city_id, city);
    }
    city.hours.push(new Date(row.start).getTime());
  }
  return [...cities.values()];
}

async function archiveSamples(openMeteo: OpenMeteo, city: CityHours) {
  const samples = new Map<number, Sample>();
  for (const [startDate, endDate] of archiveRanges(neededDates(city.hours))) {
    const received = await fetchSamples(openMeteo, "archive", {
      ...location(city),
      hourly: VARIABLES.join(","),
      models: "ecmwf_ifs",
      timezone: "GMT",
      start_date: startDate,
      end_date: endDate,
    });
    for (const [instant, values] of received) samples.set(instant, values);
  }
  return samples;
}

function forecastSamples(openMeteo: OpenMeteo, city: CityHours) {
  return fetchSamples(openMeteo, "forecast", {
    ...location(city),
    hourly: [...VARIABLES, FORECAST_ONLY].join(","),
    timezone: "GMT",
    start_hour: providerHour(city.hours[0]!),
    end_hour: providerHour(city.hours.at(-1)! + HOUR_MS),
  });
}

/** The dates of the samples an hour needs: its own, and the next one for its precipitation. */
function neededDates(hours: number[]) {
  return [...new Set(hours.flatMap((hour) => [utcDate(hour), utcDate(hour + HOUR_MS)]))].sort();
}

/** Splits sorted dates into runs of consecutive dates of at most two weeks each. */
function archiveRanges(dates: string[]) {
  const ranges: [string, string][] = [];
  for (const date of dates) {
    const last = ranges.at(-1);
    if (
      last &&
      nextDate(last[1]) === date &&
      daysBetween(last[0], date) < ARCHIVE_DAYS_PER_REQUEST
    ) {
      last[1] = date;
    } else {
      ranges.push([date, date]);
    }
  }
  return ranges;
}

function daysBetween(from: string, to: string) {
  return (utcMidnight(to)! - utcMidnight(from)!) / (24 * HOUR_MS);
}

async function fetchSamples(
  openMeteo: OpenMeteo,
  api: "forecast" | "archive",
  params: Record<string, string>,
) {
  const samples = new Map<number, Sample>();
  try {
    const response = hourlyResponse.safeParse(await openMeteo.get(api, params));
    if (!response.success) throw new OpenMeteoUnavailable(`Invalid Open-Meteo ${api} response.`);

    const { time, ...values } = response.data.hourly;
    if (Object.values(values).some((column) => column.length !== time.length)) {
      throw new OpenMeteoUnavailable(`Open-Meteo ${api} returned series of different lengths.`);
    }
    for (const [index, hour] of time.entries()) {
      samples.set(Date.parse(`${hour}Z`), {
        temperature_2m: values.temperature_2m[index]!,
        apparent_temperature: values.apparent_temperature[index]!,
        weather_code: values.weather_code[index]!,
        precipitation: values.precipitation[index]!,
        wind_speed_10m: values.wind_speed_10m[index]!,
        relative_humidity_2m: values.relative_humidity_2m[index]!,
        precipitation_probability: values.precipitation_probability?.[index] ?? null,
      });
    }
  } catch (error) {
    if (!(error instanceof OpenMeteoUnavailable)) throw error;
    console.warn(error.message);
  }
  return samples;
}

/**
 * Writes the hours whose samples arrived, if their city is still the one they were fetched for.
 * Observed Weather is never revised, and a Forecast never replaces it.
 */
async function save(
  db: BunSQLDatabase,
  status: Status,
  city: CityHours,
  samples: Map<number, Sample>,
) {
  const rows = city.hours.flatMap((hour) => {
    const current = samples.get(hour);
    // Open-Meteo stamps precipitation at the end of the hour it fell in.
    const next = samples.get(hour + HOUR_MS);
    if (!current || !next) return [];
    return [
      {
        start: new Date(hour).toISOString(),
        temperature_c: current.temperature_2m,
        apparent_temperature_c: current.apparent_temperature,
        weather_code: current.weather_code,
        precipitation_mm: next.precipitation,
        precipitation_probability_pct: roundOrNull(current.precipitation_probability),
        wind_speed_kmh: current.wind_speed_10m,
        relative_humidity_pct: roundOrNull(current.relative_humidity_2m),
      },
    ];
  });
  if (rows.length === 0) return;

  const replaceable =
    status === "observed"
      ? sql`not (weather_hours.status = 'observed' and weather_hours.city_id = excluded.city_id)`
      : sql`weather_hours.status = 'forecast' or weather_hours.city_id <> excluded.city_id`;

  await db.execute(sql`
    insert into weather_hours (
      start, city_id, status, temperature_c, apparent_temperature_c, weather_code,
      precipitation_mm, precipitation_probability_pct, wind_speed_kmh, relative_humidity_pct
    )
    select
      r.start, ${city.cityId}::uuid, ${status}::weather_hour_status, r.temperature_c,
      r.apparent_temperature_c, r.weather_code, r.precipitation_mm,
      r.precipitation_probability_pct, r.wind_speed_kmh, r.relative_humidity_pct
    from jsonb_to_recordset(${JSON.stringify(rows)}::text::jsonb) as r(
      start timestamptz,
      temperature_c double precision,
      apparent_temperature_c double precision,
      weather_code smallint,
      precipitation_mm double precision,
      precipitation_probability_pct smallint,
      wind_speed_kmh double precision,
      relative_humidity_pct smallint
    )
    where ${city.cityId}::uuid = (
      select s.city_id from weather_stays s where s.start <= r.start order by s.start desc limit 1
    )
    on conflict (start) do update set
      city_id = excluded.city_id,
      status = excluded.status,
      temperature_c = excluded.temperature_c,
      apparent_temperature_c = excluded.apparent_temperature_c,
      weather_code = excluded.weather_code,
      precipitation_mm = excluded.precipitation_mm,
      precipitation_probability_pct = excluded.precipitation_probability_pct,
      wind_speed_kmh = excluded.wind_speed_kmh,
      relative_humidity_pct = excluded.relative_humidity_pct
    where ${replaceable}
  `);
}

function location(city: CityHours) {
  return { latitude: String(city.latitude), longitude: String(city.longitude) };
}

function providerHour(ms: number) {
  return new Date(ms).toISOString().slice(0, 16);
}

function roundOrNull(value: number | null) {
  return value === null ? null : Math.round(value);
}
