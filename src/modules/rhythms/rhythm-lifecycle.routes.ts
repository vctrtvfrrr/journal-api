import { and, desc, eq, gte, lte, or, isNull } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import type { Clock } from "../../lib/clock";
import { parseRhythmId, rhythmDate, rhythmId } from "./rhythm-input";
import { rhythmStartsOn, rhythmResponse, touchRhythm, withLockedRhythm } from "./rhythm-store";
import { rhythmEndedPeriods, rhythmPauses } from "./rhythms.table";

const pauseInput = z
  .strictObject({ starts_on: rhythmDate, ends_on: rhythmDate })
  .refine(({ starts_on, ends_on }) => starts_on <= ends_on, {
    path: ["ends_on"],
    message: "The last date must be on or after the first date.",
  });

const endInput = z.strictObject({ starts_on: rhythmDate });
const reactivationInput = z.strictObject({ on: rhythmDate });

export function rhythmLifecycleRoutes(db: BunSQLDatabase, clock: Clock): Routes {
  return {
    "/rhythms/:id/reactivation": {
      POST: async (request) => {
        const id = parseRhythmId(request.params.id);
        if (id instanceof Response) return id;
        const body = await readBody(request, reactivationInput);
        if (body instanceof Response) return body;

        return withLockedRhythm(db, id, async (tx) => {
          const { on } = body;
          const [openPeriod] = await tx
            .select({ starts_on: rhythmEndedPeriods.starts_on })
            .from(rhythmEndedPeriods)
            .where(and(eq(rhythmEndedPeriods.rhythm_id, id), isNull(rhythmEndedPeriods.ends_on)))
            .limit(1);
          if (!openPeriod) return problem(409, "The Rhythm has no open ended period.");
          const { starts_on } = openPeriod;
          if (on < starts_on) return problem(400, `Reactivation must be on or after ${starts_on}.`);

          const period = and(
            eq(rhythmEndedPeriods.rhythm_id, id),
            eq(rhythmEndedPeriods.starts_on, starts_on),
          );
          if (on === starts_on) {
            await tx.delete(rhythmEndedPeriods).where(period);
          } else {
            const ends_on = Temporal.PlainDate.from(on).subtract({ days: 1 }).toString();
            await tx.update(rhythmEndedPeriods).set({ ends_on }).where(period);
          }
          await touchRhythm(tx, id, clock);
          return rhythmResponse(tx, id);
        });
      },
    },
    "/rhythms/:id/end": {
      POST: async (request) => {
        const id = parseRhythmId(request.params.id);
        if (id instanceof Response) return id;
        const body = await readBody(request, endInput);
        if (body instanceof Response) return body;

        return withLockedRhythm(db, id, async (tx) => {
          const { starts_on } = body;
          if (starts_on < (await rhythmStartsOn(tx, id)))
            return problem(400, "The date is earlier than the Rhythm's start.");

          const [overlap] = await tx
            .select()
            .from(rhythmEndedPeriods)
            .where(
              and(
                eq(rhythmEndedPeriods.rhythm_id, id),
                or(isNull(rhythmEndedPeriods.ends_on), gte(rhythmEndedPeriods.ends_on, starts_on)),
              ),
            )
            .orderBy(desc(rhythmEndedPeriods.starts_on))
            .limit(1);
          if (overlap?.ends_on === null)
            return problem(
              409,
              `The Rhythm has an open ended period starting on ${overlap.starts_on}.`,
            );
          if (overlap)
            return problem(
              409,
              `The new ended period would overlap the period from ${overlap.starts_on} through ${overlap.ends_on}.`,
            );

          await tx.insert(rhythmEndedPeriods).values({ rhythm_id: id, starts_on });
          await touchRhythm(tx, id, clock);
          return rhythmResponse(tx, id);
        });
      },
    },
    "/rhythms/:id/pauses": {
      POST: async (request) => {
        const id = parseRhythmId(request.params.id);
        if (id instanceof Response) return id;
        const body = await readBody(request, pauseInput);
        if (body instanceof Response) return body;

        return withLockedRhythm(db, id, async (tx) => {
          const { starts_on, ends_on } = body;
          if (starts_on < (await rhythmStartsOn(tx, id)))
            return problem(400, "The date is earlier than the Rhythm's start.");

          const [overlap] = await tx
            .select({ starts_on: rhythmPauses.starts_on, ends_on: rhythmPauses.ends_on })
            .from(rhythmPauses)
            .where(
              and(
                eq(rhythmPauses.rhythm_id, id),
                lte(rhythmPauses.starts_on, ends_on),
                gte(rhythmPauses.ends_on, starts_on),
              ),
            )
            .limit(1);
          if (overlap)
            return problem(
              409,
              `The Rhythm already has a Pause from ${overlap.starts_on} through ${overlap.ends_on}.`,
            );

          await tx.insert(rhythmPauses).values({ rhythm_id: id, id: Bun.randomUUIDv7(), ...body });
          await touchRhythm(tx, id, clock);
          return rhythmResponse(tx, id, { status: 201 });
        });
      },
    },
    "/rhythms/:id/pauses/:pause_id": {
      DELETE: async ({ params }) => {
        const id = parseRhythmId(params.id);
        if (id instanceof Response) return id;
        const pauseId = rhythmId.safeParse(params.pause_id);
        if (!pauseId.success) return problem(400, "Pause ID must be a UUIDv7.");

        return withLockedRhythm(db, id, async (tx) => {
          const [deleted] = await tx
            .delete(rhythmPauses)
            .where(and(eq(rhythmPauses.rhythm_id, id), eq(rhythmPauses.id, pauseId.data)))
            .returning({ id: rhythmPauses.id });
          if (!deleted) return problem(404, `This Rhythm has no Pause with ID ${pauseId.data}.`);

          await touchRhythm(tx, id, clock);
          return rhythmResponse(tx, id);
        });
      },
    },
  };
}
