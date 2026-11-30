import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { readBody } from "../../http/body";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";
import type { Clock } from "../../lib/clock";
import { trimWhitespace } from "../../lib/text";
import { type OpenMeteo, OpenMeteoUnavailable } from "./open-meteo";
import { searchCities } from "./weather-cities";
import { weatherDay } from "./weather-day";
import { changeCity, correctCity, listStays } from "./weather-stays";
import { floorHour, HOUR_MS } from "./zoned-time";

export interface WeatherDependencies {
  clock: Clock;
  openMeteo: OpenMeteo;
}

const cityChange = z.strictObject({ city_id: z.uuidv7() });
const dateTime = z.iso.datetime({ offset: true });

const FIRST_CORRECTABLE_HOUR = Date.parse("2017-01-01T00:00:00Z");
const fullHour = z
  .string()
  .transform((value) => value.toUpperCase())
  .pipe(dateTime)
  .pipe(
    z
      .string()
      .refine(
        (value) =>
          /:00(\.0+)?(Z|[+-]\d{2}:\d{2})$/.test(value) && Date.parse(value) % HOUR_MS === 0,
        { message: "Must be a full hour, such as 2026-11-23T10:00:00Z.", abort: true },
      ),
  )
  .transform((value) => new Date(value));
const cityCorrection = z
  .strictObject({
    city_id: z.uuidv7(),
    start: fullHour.refine(
      (start) => start.getTime() >= FIRST_CORRECTABLE_HOUR,
      "Must be at or after 2017-01-01T00:00:00Z.",
    ),
    end: fullHour,
  })
  // Zod still runs this refinement when a bound failed, but with that bound's raw value.
  .refine(({ start, end }) => !(start instanceof Date && end instanceof Date) || start < end, {
    path: ["end"],
    message: "Must be after start.",
  });

export function weatherRoutes(db: BunSQLDatabase, { clock, openMeteo }: WeatherDependencies) {
  return {
    "/weather/cities": {
      async GET(request: Request) {
        const q = trimWhitespace(new URL(request.url).searchParams.get("q") ?? "");
        if (!q || [...q].length > 100) {
          return problem(400, "The q query parameter must have 1 to 100 characters.");
        }
        try {
          return json<Schema<"WeatherCity">[]>(await searchCities(db, openMeteo, q));
        } catch (error) {
          if (!(error instanceof OpenMeteoUnavailable)) throw error;
          return problem(503, "The weather provider is unavailable.");
        }
      },
    },
    "/weather/stays": {
      async GET(request: Request) {
        const query = new URL(request.url).searchParams;
        const from = stayBound(query, "from");
        if (from instanceof Response) return from;
        const to = stayBound(query, "to");
        if (to instanceof Response) return to;
        if (
          from &&
          to &&
          (from.sortMs > to.sortMs || (from.sortMs === to.sortMs && from.fraction >= to.fraction))
        ) {
          return problem(400, "The from query parameter must be before to.");
        }

        // Stay boundaries are whole hours. Truncate the lower bound and round the upper
        // bound up so even a fraction of a second past a boundary counts as overlap.
        const lower = from?.sortMs;
        const upper = to?.upperMs;
        return json<Schema<"WeatherStay">[]>(await listStays(db, lower, upper));
      },
    },
    "/weather/city-change": {
      async POST(request: Request) {
        const input = await readBody(request, cityChange);
        if (input instanceof Response) return input;

        const stays = await changeCity(db, clock, input.city_id);
        if (!stays) return unknownCity(input.city_id);
        return json<Schema<"WeatherStay">[]>(stays);
      },
    },
    "/weather/city-corrections": {
      async POST(request: Request) {
        const input = await readBody(request, cityCorrection);
        if (input instanceof Response) return input;

        const endOfCurrentHour = floorHour(clock.now().getTime()) + HOUR_MS;
        if (input.end.getTime() > endOfCurrentHour) {
          const limit = new Date(endOfCurrentHour).toISOString().replace(".000Z", "Z");
          return problem(422, "The correction cannot be applied.", {
            errors: [
              {
                pointer: "#/end",
                detail: `Must be at most the end of the current hour, ${limit}.`,
              },
            ],
          });
        }

        const stays = await correctCity(db, input.city_id, input.start, input.end);
        if (!stays) return unknownCity(input.city_id);
        return json<Schema<"WeatherStay">[]>(stays);
      },
    },
    "/weather/days/:date": {
      async GET(request: Bun.BunRequest<"/weather/days/:date">) {
        const day = await weatherDay(db, clock, request.params.date);
        if (!day)
          return problem(400, "The date must be today or a date that exists, such as 2026-11-30.");
        return json<Schema<"WeatherDay">>(day);
      },
    },
  };
}

function unknownCity(cityId: string) {
  return problem(422, "The city cannot be used.", {
    errors: [{ pointer: "#/city_id", detail: `City ${cityId} does not exist.` }],
  });
}

function stayBound(query: URLSearchParams, key: "from" | "to") {
  const value = query.get(key)?.toUpperCase();
  if (value === undefined) return;

  const bound = parseStayBound(value);
  if (bound) return bound;
  return problem(
    400,
    `The ${key} query parameter must be a date-time, such as 2026-11-01T00:00:00Z.`,
  );
}

function parseStayBound(value: string) {
  const match = /^(.*T\d{2}:\d{2}:)(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return;
  const [, minute, second, decimal, offset] = match;
  const leapSecond = second === "60";
  const timestamp = minute! + (leapSecond ? "59" : second!) + offset!;
  if (!dateTime.safeParse(timestamp).success) return;

  const wholeSecondMs = Date.parse(timestamp);
  const fraction = (decimal ?? "").replace(/0+$/, "");
  if (leapSecond) {
    const nextMinute = new Date(wholeSecondMs + 1000);
    // A positive leap second follows the last UTC minute of a month.
    if (!nextMinute.toISOString().endsWith("-01T00:00:00.000Z")) return;
    // Sort it after second 59, but before the next whole-hour Stay boundary.
    return { sortMs: wholeSecondMs + 999, fraction, upperMs: nextMinute.getTime() };
  }
  return { sortMs: wholeSecondMs, fraction, upperMs: wholeSecondMs + (fraction ? 1000 : 0) };
}
