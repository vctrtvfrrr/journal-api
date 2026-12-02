import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import type { Clock } from "../../lib/clock";
import { readRhythmProjections, rhythmReadSnapshot } from "./rhythm-facts";
import { rhythmDate } from "./rhythm-input";
import { meetsTarget, numericResponse, targetValue } from "./rhythm-projection";
import { rhythmToday } from "./rhythm-today";

export function rhythmDayRoutes(db: BunSQLDatabase, clock: Clock): Routes {
  return {
    "/rhythm-days/:date": {
      GET: ({ params }) => {
        const parsed = rhythmDate.safeParse(params.date);
        if (!parsed.success) return problem(400, "The requested date must be a Civil Date.");
        const date = Temporal.PlainDate.from(parsed.data);
        return db.transaction(async (tx) => {
          const today = await rhythmToday(tx, clock);
          // A longer Target can look back at most 365 days from the requested date.
          const lookback = date.subtract({ days: 365 });
          const from = lookback.year < 1 ? Temporal.PlainDate.from("0001-01-01") : lookback;
          const projections = await readRhythmProjections(tx, from, date);
          const items: Schema<"RhythmDayItem">[] = [];
          const others: Schema<"RhythmDayItem">[] = [];
          for (const projection of projections) {
            const day = projection.day(date);
            if (!day) continue;
            const { id, name, kind, values, counter_unit } = projection.rhythm;
            const window = projection.targetWindow(date);
            const direction = window?.version.direction ?? null;
            let progress: Schema<"RhythmDayProgress"> | null = null;
            if (window && window.period !== "day") {
              const done = projection.qualifyingTotal(window.startsOn, date);
              const clipped = window.nominalEnd.year > 9999;
              const target = window.partial || clipped ? null : targetValue(window.version, kind);
              progress = {
                period: window.period,
                starts_on: window.nominalStart.toString(),
                ends_on: clipped ? "9999-12-31" : window.nominalEnd.toString(),
                done: numericResponse(kind, done),
                target: target === null ? null : numericResponse(kind, target),
                met: target === null ? null : meetsTarget(direction, done, target),
              };
            }
            const met = progress?.met ?? day.dailyMet;
            const automatic =
              day.expected &&
              (day.version.schedule !== null || direction === "bad" || met !== true);
            const list = day.entry || day.note || automatic ? items : others;
            list.push({
              id,
              name,
              kind,
              values,
              counter_unit,
              state: day.state,
              version: day.version,
              entry: day.entry,
              note: day.note,
              daily_met: day.dailyMet,
              progress,
            });
          }
          return json<Schema<"RhythmDay">>({ date: parsed.data, today, items, others });
        }, rhythmReadSnapshot);
      },
    },
  };
}
