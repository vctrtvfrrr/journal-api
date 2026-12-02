import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import { readRhythmProjections, rhythmReadSnapshot } from "./rhythm-facts";
import { parseRhythmId, rhythmDate } from "./rhythm-input";
import { projectRhythmReport } from "./rhythm-report";
import { rhythmNotFound } from "./rhythm-store";
import { rhythmTargetPeriod } from "./rhythms.table";

const reportQuery = z.object({
  from: rhythmDate,
  to: rhythmDate,
  granularity: z.enum(rhythmTargetPeriod.enumValues),
});

export function rhythmReportRoutes(db: BunSQLDatabase): Routes {
  return {
    "/rhythms/:id/report": {
      GET: async (request) => {
        const id = parseRhythmId(request.params.id);
        if (id instanceof Response) return id;

        const search = new URL(request.url).searchParams;
        const query = reportQuery.safeParse({
          from: search.get("from"),
          to: search.get("to"),
          granularity: search.get("granularity"),
        });
        if (!query.success) {
          return problem(
            400,
            "The report requires from and to Civil Dates and a valid granularity.",
          );
        }
        const { from, to, granularity } = query.data;
        const first = Temporal.PlainDate.from(from);
        const last = Temporal.PlainDate.from(to);
        if (Temporal.PlainDate.compare(first, last) > 0) {
          return problem(
            400,
            "The report's last Civil Date must be on or after its first Civil Date.",
          );
        }

        const [projection] = await db.transaction(
          (tx) => readRhythmProjections(tx, first, last, id),
          rhythmReadSnapshot,
        );
        if (!projection) return rhythmNotFound(id);
        return json<Schema<"RhythmReport">>(
          projectRhythmReport(projection, first, last, granularity),
        );
      },
    },
  };
}
