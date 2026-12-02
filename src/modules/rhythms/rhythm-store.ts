import { eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";
import type { Clock } from "../../lib/clock";
import {
  rhythmEndedPeriods,
  rhythmPauses,
  rhythms,
  rhythmValues,
  rhythmVersions,
} from "./rhythms.table";

export type RhythmTransaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

export function rhythmNotFound(id: string) {
  return problem(404, `Rhythm ${id} does not exist.`);
}

// Hold the same lock when checking or changing the catalog, versions, lifecycle, or recordings.
export function withLockedRhythm(
  db: BunSQLDatabase,
  id: string,
  write: (tx: RhythmTransaction, rhythm: typeof rhythms.$inferSelect) => Promise<Response>,
) {
  return db.transaction(async (tx) => {
    const [rhythm] = await tx.select().from(rhythms).where(eq(rhythms.id, id)).for("update");
    if (!rhythm) return rhythmNotFound(id);
    return write(tx, rhythm);
  });
}

export function touchRhythm(tx: RhythmTransaction, id: string, clock: Clock) {
  return tx.update(rhythms).set({ updated_at: clock.now() }).where(eq(rhythms.id, id));
}

export async function rhythmStartsOn(tx: RhythmTransaction, id: string) {
  const [first] = await tx
    .select({ starts_on: rhythmVersions.starts_on })
    .from(rhythmVersions)
    .where(eq(rhythmVersions.rhythm_id, id))
    .orderBy(rhythmVersions.starts_on)
    .limit(1);
  return first!.starts_on;
}

export function versionResponse(row: typeof rhythmVersions.$inferSelect): Schema<"RhythmVersion"> {
  return {
    starts_on: row.starts_on,
    direction: row.direction,
    target: row.target_milli === null ? null : row.target_milli / 1000,
    target_level_id: row.target_level_id,
    target_period: row.target_period,
    schedule: row.schedule,
    step: row.step_milli === null ? null : row.step_milli / 1000,
  };
}

// Use a consistent snapshot for standalone reads and the existing transaction for writes.
export async function readRhythms(
  db: BunSQLDatabase | RhythmTransaction,
  id?: string,
): Promise<Schema<"Rhythm">[]> {
  const rows = await db
    .select()
    .from(rhythms)
    .where(id === undefined ? undefined : eq(rhythms.id, id));
  if (rows.length === 0) return [];

  const values = await db
    .select()
    .from(rhythmValues)
    .where(id === undefined ? undefined : eq(rhythmValues.rhythm_id, id))
    .orderBy(rhythmValues.position);
  const versions = await db
    .select()
    .from(rhythmVersions)
    .where(id === undefined ? undefined : eq(rhythmVersions.rhythm_id, id))
    .orderBy(rhythmVersions.starts_on);
  const pauses = await db
    .select()
    .from(rhythmPauses)
    .where(id === undefined ? undefined : eq(rhythmPauses.rhythm_id, id))
    .orderBy(rhythmPauses.starts_on);
  const ends = await db
    .select()
    .from(rhythmEndedPeriods)
    .where(id === undefined ? undefined : eq(rhythmEndedPeriods.rhythm_id, id))
    .orderBy(rhythmEndedPeriods.starts_on);

  const valuesByRhythm = Map.groupBy(values, (row) => row.rhythm_id);
  const versionsByRhythm = Map.groupBy(versions, (row) => row.rhythm_id);
  const pausesByRhythm = Map.groupBy(pauses, (row) => row.rhythm_id);
  const endsByRhythm = Map.groupBy(ends, (row) => row.rhythm_id);

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    values: (valuesByRhythm.get(row.id) ?? []).map(({ id, label }) => ({ id, label })),
    versions: (versionsByRhythm.get(row.id) ?? []).map(versionResponse),
    pauses: (pausesByRhythm.get(row.id) ?? []).map(({ id, starts_on, ends_on }) => ({
      id,
      starts_on,
      ends_on,
    })),
    ended_periods: (endsByRhythm.get(row.id) ?? []).map(({ starts_on, ends_on }) => ({
      starts_on,
      ends_on,
    })),
    counter_unit:
      row.unit_singular === null
        ? null
        : {
            singular: row.unit_singular,
            plural: row.unit_plural!,
          },
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  }));
}

export async function rhythmResponse(tx: RhythmTransaction, id: string, init?: ResponseInit) {
  const [rhythm] = await readRhythms(tx, id);
  return rhythm ? json<Schema<"Rhythm">>(rhythm, init) : rhythmNotFound(id);
}
