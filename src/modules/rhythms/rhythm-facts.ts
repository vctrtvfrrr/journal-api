import { and, eq, gte, lte } from "drizzle-orm";
import type { Schema } from "../../http/json";
import { RhythmProjection } from "./rhythm-projection";
import { readRhythms, type RhythmTransaction } from "./rhythm-store";
import { rhythmEntries, rhythmMarks, rhythmNotes } from "./rhythms.table";

export const rhythmReadSnapshot = {
  isolationLevel: "repeatable read",
  accessMode: "read only",
} as const;

export async function readRhythmProjections(
  tx: RhythmTransaction,
  from: Temporal.PlainDate,
  to: Temporal.PlainDate,
  id?: string,
) {
  const rhythms = await readRhythms(tx, id);
  if (rhythms.length === 0) return [];
  const start = from.toString();
  const end = to.toString();
  const entries = await tx
    .select()
    .from(rhythmEntries)
    .where(
      and(
        gte(rhythmEntries.date, start),
        lte(rhythmEntries.date, end),
        id === undefined ? undefined : eq(rhythmEntries.rhythm_id, id),
      ),
    );
  const marks = await tx
    .select()
    .from(rhythmMarks)
    .where(
      and(
        gte(rhythmMarks.date, start),
        lte(rhythmMarks.date, end),
        id === undefined ? undefined : eq(rhythmMarks.rhythm_id, id),
      ),
    );
  const notes = await tx
    .select()
    .from(rhythmNotes)
    .where(
      and(
        gte(rhythmNotes.date, start),
        lte(rhythmNotes.date, end),
        id === undefined ? undefined : eq(rhythmNotes.rhythm_id, id),
      ),
    );

  const entriesByRhythm = Map.groupBy(entries, (entry) => entry.rhythm_id);
  const marksByRhythm = Map.groupBy(marks, (mark) => mark.rhythm_id);
  const notesByRhythm = Map.groupBy(notes, (note) => note.rhythm_id);

  return rhythms.map((rhythm) => {
    const marksByDate = Map.groupBy(marksByRhythm.get(rhythm.id) ?? [], (mark) => mark.date);
    const entries = (entriesByRhythm.get(rhythm.id) ?? []).map((row) =>
      projectEntry(row, marksByDate.get(row.date) ?? []),
    );
    return new RhythmProjection(rhythm, entries, notesByRhythm.get(rhythm.id) ?? []);
  });
}

function projectEntry(
  { date, type, amount_milli, level_id }: typeof rhythmEntries.$inferSelect,
  marks: (typeof rhythmMarks.$inferSelect)[],
): Schema<"RhythmEntry"> {
  switch (type) {
    case "check":
      return { date, type };
    case "counter":
      return { date, type, amount: amount_milli! / 1000 };
    case "scale":
      return { date, type, level_id: level_id! };
    case "tag":
      return { date, type, marks: marks.map(({ value_id, count }) => ({ value_id, count })) };
  }
}
