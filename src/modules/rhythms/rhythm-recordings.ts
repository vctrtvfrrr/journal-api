import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";
import { counterAmount, rhythmId, toThousandths } from "./rhythm-input";
import type { RhythmTransaction } from "./rhythm-store";
import { rhythmEntries, rhythmMarks, rhythmNotes, rhythms, rhythmValues } from "./rhythms.table";

const tagMarks = z
  .array(z.strictObject({ value_id: rhythmId, count: z.int().min(1).max(2_147_483_647) }))
  .min(1)
  .superRefine((marks, ctx) => {
    const seen = new Set<string>();
    for (const [index, { value_id }] of marks.entries()) {
      if (seen.has(value_id)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "value_id"],
          message: "Each value_id must appear only once.",
        });
      }
      seen.add(value_id);
    }
  });

export const entryInput = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("check") }),
  z.strictObject({ type: z.literal("counter"), amount: counterAmount }),
  z.strictObject({ type: z.literal("scale"), level_id: rhythmId }),
  z.strictObject({ type: z.literal("tag"), marks: tagMarks }),
]);

export const noteInput = z.strictObject({
  text: z
    .string()
    .trim()
    .refine(
      (text) => text.length > 0 && !text.includes("\0") && [...text].length <= 500,
      "Must contain between 1 and 500 characters after trimming.",
    ),
});

export async function putEntry(
  tx: RhythmTransaction,
  { id, kind }: typeof rhythms.$inferSelect,
  date: string,
  input: Schema<"RhythmEntryInput">,
) {
  if (input.type !== kind) return problem(422, `This Rhythm only accepts ${kind} Entries.`);

  const valueIds =
    input.type === "scale"
      ? [input.level_id]
      : input.type === "tag"
        ? input.marks.map(({ value_id }) => value_id)
        : [];
  if (valueIds.length > 0) {
    const values = await tx
      .select({ id: rhythmValues.id })
      .from(rhythmValues)
      .where(and(eq(rhythmValues.rhythm_id, id), inArray(rhythmValues.id, valueIds)));
    const catalogIds = new Set(values.map((value) => value.id));
    const unknown = valueIds.findIndex((value) => !catalogIds.has(value));
    if (unknown !== -1) {
      return problem(422, "The Entry value cannot be used.", {
        errors: [
          {
            pointer: input.type === "scale" ? "#/level_id" : `#/marks/${unknown}/value_id`,
            detail: "The value does not belong to this Rhythm.",
          },
        ],
      });
    }
  }

  const fields = {
    amount_milli: input.type === "counter" ? toThousandths(input.amount) : null,
    level_id: input.type === "scale" ? input.level_id : null,
  };
  await tx
    .insert(rhythmEntries)
    .values({ rhythm_id: id, date, type: input.type, ...fields })
    .onConflictDoUpdate({
      target: [rhythmEntries.rhythm_id, rhythmEntries.date],
      set: fields,
    });
  if (input.type === "tag") {
    await tx
      .delete(rhythmMarks)
      .where(and(eq(rhythmMarks.rhythm_id, id), eq(rhythmMarks.date, date)));
    await tx
      .insert(rhythmMarks)
      .values(input.marks.map((mark) => ({ rhythm_id: id, date, ...mark })));
  }

  return json<Schema<"RhythmEntry">>({ date, ...input });
}

export async function deleteEntry(tx: RhythmTransaction, id: string, date: string) {
  const [entry] = await tx
    .delete(rhythmEntries)
    .where(and(eq(rhythmEntries.rhythm_id, id), eq(rhythmEntries.date, date)))
    .returning({ date: rhythmEntries.date });
  return entry
    ? new Response(null, { status: 204 })
    : problem(404, `This Rhythm has no Entry for ${date}.`);
}

export async function putNote(
  tx: RhythmTransaction,
  rhythm_id: string,
  date: string,
  text: string,
) {
  await tx
    .insert(rhythmNotes)
    .values({ rhythm_id, date, text })
    .onConflictDoUpdate({ target: [rhythmNotes.rhythm_id, rhythmNotes.date], set: { text } });
  return json<Schema<"RhythmNote">>({ date, text });
}

export async function deleteNote(tx: RhythmTransaction, id: string, date: string) {
  const [note] = await tx
    .delete(rhythmNotes)
    .where(and(eq(rhythmNotes.rhythm_id, id), eq(rhythmNotes.date, date)))
    .returning({ date: rhythmNotes.date });
  return note
    ? new Response(null, { status: 204 })
    : problem(404, `This Rhythm has no Note for ${date}.`);
}
