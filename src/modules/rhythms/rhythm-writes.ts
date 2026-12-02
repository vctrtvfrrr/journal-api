import { and, eq, inArray, lt, sql } from "drizzle-orm";
import type { Schema } from "../../http/json";
import { problem } from "../../http/problem";
import type { Clock } from "../../lib/clock";
import { catalogSizeError, rejectedConfiguration } from "./rhythm-input";
import { type RhythmTransaction, rhythmResponse, touchRhythm } from "./rhythm-store";
import {
  rhythmEntries,
  rhythmMarks,
  rhythmNotes,
  rhythms,
  rhythmValues,
  rhythmVersions,
} from "./rhythms.table";

type RhythmRow = typeof rhythms.$inferSelect;

export async function hasRhythmRecordings(tx: RhythmTransaction, id: string, before?: string) {
  const [entry] = await tx
    .select({ date: rhythmEntries.date })
    .from(rhythmEntries)
    .where(
      and(
        eq(rhythmEntries.rhythm_id, id),
        before === undefined ? undefined : lt(rhythmEntries.date, before),
      ),
    )
    .limit(1);
  if (entry) return true;

  const [note] = await tx
    .select({ date: rhythmNotes.date })
    .from(rhythmNotes)
    .where(
      and(
        eq(rhythmNotes.rhythm_id, id),
        before === undefined ? undefined : lt(rhythmNotes.date, before),
      ),
    )
    .limit(1);
  return note !== undefined;
}

async function replaceCatalog(
  tx: RhythmTransaction,
  { id, kind }: RhythmRow,
  changes: Schema<"RhythmValueInput">[],
) {
  const sizeError = catalogSizeError(kind, changes.length);
  if (sizeError) return sizeError;

  const existing = await tx
    .select()
    .from(rhythmValues)
    .where(eq(rhythmValues.rhythm_id, id))
    .orderBy(rhythmValues.position);
  const byId = new Map(existing.map((value) => [value.id, value]));
  const retained = changes.flatMap(({ id }) => (id === undefined ? [] : [id]));
  const unknown = changes.findIndex(({ id }) => id !== undefined && !byId.has(id));
  if (unknown !== -1) {
    return rejectedConfiguration(
      `#/values/${unknown}/id`,
      "The value does not belong to this Rhythm.",
    );
  }

  const retainedIds = new Set(retained);
  const retainedInOrder = existing.filter((value) => retainedIds.has(value.id));
  if (kind === "scale" && retainedInOrder.some((value, i) => value.id !== retained[i])) {
    const [entry] = await tx
      .select({ date: rhythmEntries.date })
      .from(rhythmEntries)
      .where(eq(rhythmEntries.rhythm_id, id))
      .limit(1);
    if (entry)
      return problem(
        409,
        "This Scale has Rhythm Entries. Keep its existing levels in the same order.",
      );
  }

  const removed = existing.filter((value) => !retainedIds.has(value.id)).map((value) => value.id);
  if (removed.length > 0) {
    if (kind === "scale") {
      const [version] = await tx
        .select({ starts_on: rhythmVersions.starts_on })
        .from(rhythmVersions)
        .where(
          and(eq(rhythmVersions.rhythm_id, id), inArray(rhythmVersions.target_level_id, removed)),
        )
        .limit(1);
      if (version)
        return problem(409, "A Rhythm Version Target uses the level you tried to remove.");
      const [entry] = await tx
        .select({ date: rhythmEntries.date })
        .from(rhythmEntries)
        .where(and(eq(rhythmEntries.rhythm_id, id), inArray(rhythmEntries.level_id, removed)))
        .limit(1);
      if (entry) return problem(409, "A Rhythm Entry uses the level you tried to remove.");
    } else {
      const [mark] = await tx
        .select({ date: rhythmMarks.date })
        .from(rhythmMarks)
        .where(and(eq(rhythmMarks.rhythm_id, id), inArray(rhythmMarks.value_id, removed)))
        .limit(1);
      if (mark) return problem(409, "A Rhythm Entry uses the value you tried to remove.");
    }
    await tx
      .delete(rhythmValues)
      .where(and(eq(rhythmValues.rhythm_id, id), inArray(rhythmValues.id, removed)));
  }

  if (retained.length > 0) {
    // Vacate the new positions so the unique constraint never sees overlapping ranks.
    const offset = Math.max(existing.at(-1)?.position ?? 0, changes.length);
    await tx
      .update(rhythmValues)
      .set({ position: sql`${rhythmValues.position} + ${offset}` })
      .where(eq(rhythmValues.rhythm_id, id));
  }
  await tx
    .insert(rhythmValues)
    .values(
      changes.map((value, index) => ({
        rhythm_id: id,
        kind,
        id: value.id ?? Bun.randomUUIDv7(),
        label: value.label,
        position: index + 1,
      })),
    )
    .onConflictDoUpdate({
      target: [rhythmValues.rhythm_id, rhythmValues.id],
      set: { label: sql`excluded.label`, position: sql`excluded.position` },
    });
}

export async function updateRhythm(
  tx: RhythmTransaction,
  rhythm: RhythmRow,
  { name, values, counter_unit }: Schema<"RhythmChanges">,
  clock: Clock,
) {
  if (counter_unit && rhythm.kind !== "counter") {
    return rejectedConfiguration("#/counter_unit", "Unit labels are available only for Counter.");
  }
  if (values) {
    const conflict = await replaceCatalog(tx, rhythm, values);
    if (conflict) return conflict;
  }
  if (name !== undefined || values !== undefined || counter_unit !== undefined) {
    await tx
      .update(rhythms)
      .set({
        name,
        unit_singular: counter_unit?.singular,
        unit_plural: counter_unit?.plural ?? counter_unit?.singular,
        updated_at: clock.now(),
      })
      .where(eq(rhythms.id, rhythm.id));
  }
  return rhythmResponse(tx, rhythm.id);
}

export async function deleteRhythmVersion(
  tx: RhythmTransaction,
  id: string,
  startsOn: string,
  clock: Clock,
) {
  const versions = await tx
    .select({ starts_on: rhythmVersions.starts_on })
    .from(rhythmVersions)
    .where(eq(rhythmVersions.rhythm_id, id))
    .orderBy(rhythmVersions.starts_on);
  const index = versions.findIndex((version) => version.starts_on === startsOn);
  if (index === -1) return problem(404, `This Rhythm has no version starting on ${startsOn}.`);
  if (versions.length === 1)
    return problem(409, "The only remaining Rhythm Version cannot be deleted.");
  if (index === 0 && (await hasRhythmRecordings(tx, id, versions[1]!.starts_on))) {
    return problem(
      409,
      "A Rhythm Entry or Rhythm Note exists before the next version's start date.",
    );
  }

  await tx
    .delete(rhythmVersions)
    .where(and(eq(rhythmVersions.rhythm_id, id), eq(rhythmVersions.starts_on, startsOn)));
  await touchRhythm(tx, id, clock);
  return rhythmResponse(tx, id);
}
