import { z } from "zod";
import type { Schema } from "../../http/json";
import { problem } from "../../http/problem";
import { civilDate } from "../agenda/period";
import {
  MAX_RHYTHM_MILLI,
  rhythmDirection,
  rhythmKind,
  rhythmTargetPeriod,
  rhythmVersions,
} from "./rhythms.table";

export const rhythmId = z.uuidv7().transform((id) => id.toLowerCase());

export function parseRhythmId(value: unknown) {
  const id = rhythmId.safeParse(value);
  return id.success ? id.data : problem(400, "Rhythm ID must be a UUIDv7.");
}

export const rhythmDate = z
  .string()
  .refine(
    (value) => !value.startsWith("0000") && civilDate(value) !== undefined,
    "Must be a Civil Date in YYYY-MM-DD form.",
  );

function label(maxLength: number) {
  return z
    .string()
    .refine(
      (value) => /\S/.test(value) && !value.includes("\0") && [...value].length <= maxLength,
      `Must contain between 1 and ${maxLength} characters and cannot be blank.`,
    );
}

export function toThousandths(value: number) {
  return Math.round(value * 1000);
}

const numericTarget = z
  .number()
  .min(0)
  .max(MAX_RHYTHM_MILLI / 1000)
  .refine((value) => /^\d+(\.\d{1,3})?$/.test(String(value)), "Use up to three decimal places.");

export const counterAmount = numericTarget.min(0.001);

const weekdays = z
  .array(z.enum(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]))
  .min(1)
  .max(7)
  .refine((days) => new Set(days).size === days.length, "Each weekday can appear only once.");

const schedule = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("daily") }),
  z.strictObject({ type: z.literal("weekdays"), weekdays }),
  z.strictObject({ type: z.literal("month_day"), day: z.int().min(1).max(31) }),
  z.strictObject({ type: z.literal("month_last_day") }),
]);

const versionFields = {
  direction: z.enum(rhythmDirection.enumValues).optional(),
  target: numericTarget.optional(),
  target_period: z.enum(rhythmTargetPeriod.enumValues).optional(),
  schedule: schedule.optional(),
  step: counterAmount.optional(),
};

function validateTargetPair(
  target: number | undefined,
  level: string | number | undefined,
  period: string | undefined,
  context: z.RefinementCtx,
) {
  const hasTarget = target !== undefined || level !== undefined;
  if (hasTarget !== (period !== undefined)) {
    context.addIssue({
      code: "custom",
      path: ["target_period"],
      message: "Supply a Target and its period together.",
    });
  }
  if (target !== undefined && level !== undefined) {
    context.addIssue({ code: "custom", path: ["target"], message: "Supply only one Target." });
  }
}

const initialVersion = z
  .strictObject({ ...versionFields, target_level_position: z.int().positive().optional() })
  .superRefine(({ target, target_level_position, target_period }, ctx) =>
    validateTargetPair(target, target_level_position, target_period, ctx),
  );

export const versionInput = z
  .strictObject({ ...versionFields, target_level_id: rhythmId.optional() })
  .superRefine(({ target, target_level_id, target_period }, ctx) =>
    validateTargetPair(target, target_level_id, target_period, ctx),
  );

const counterUnit = z.strictObject({ singular: label(20), plural: label(20).optional() });

export const rhythmInput = z.strictObject({
  name: label(40),
  kind: z.enum(rhythmKind.enumValues),
  starts_on: rhythmDate,
  version: initialVersion.optional(),
  values: z.array(label(20)).min(1).optional(),
  counter_unit: counterUnit.optional(),
});

export const rhythmChanges = z.strictObject({
  name: label(40).optional(),
  values: z
    .array(z.strictObject({ id: rhythmId.optional(), label: label(20) }))
    .min(1)
    .refine((values) => {
      const ids = values.flatMap(({ id }) => (id === undefined ? [] : [id]));
      return new Set(ids).size === ids.length;
    }, "Each value ID can appear only once.")
    .optional(),
  counter_unit: counterUnit.optional(),
});

export function rejectedConfiguration(pointer: string, detail: string) {
  return problem(422, "The Rhythm configuration cannot be used.", {
    errors: [{ pointer, detail }],
  });
}

export function catalogSizeError(kind: Schema<"RhythmKind">, size: number | undefined) {
  if (kind === "scale" && (size ?? 0) < 2) {
    return rejectedConfiguration("#/values", "Scale requires at least two levels.");
  }
  if (kind === "tag" && (size ?? 0) < 1) {
    return rejectedConfiguration("#/values", "Tag requires at least one value.");
  }
  if ((kind === "check" || kind === "counter") && size !== undefined) {
    return rejectedConfiguration("#/values", "Only Scale and Tag have catalogs.");
  }
}

export function versionFieldsFor(
  kind: Schema<"RhythmKind">,
  starts_on: string,
  input: Schema<"RhythmVersionInput">,
  levelIds: Set<string>,
  initial = false,
): Omit<typeof rhythmVersions.$inferInsert, "rhythm_id"> | Response {
  const { target, target_period, target_level_id, step, schedule } = input;
  const direction = kind === "tag" ? null : (input.direction ?? "good");
  const invalid = (field: keyof Schema<"RhythmVersionInput">, detail: string) =>
    rejectedConfiguration(`#/${initial ? "version/" : ""}${field}`, detail);

  if (kind === "tag" && input.direction !== undefined) {
    return invalid("direction", "Tag Targets are always minimums.");
  }
  if (step !== undefined && kind !== "counter") {
    return invalid("step", "Step is available only for Counter.");
  }
  if (target_level_id !== undefined) {
    const field = initial ? "#/version/target_level_position" : "#/target_level_id";
    if (kind !== "scale" || !levelIds.has(target_level_id)) {
      return rejectedConfiguration(field, "The level does not belong to this Scale.");
    }
    if (target_period !== "day") return invalid("target_period", "A Scale Target always uses day.");
  }
  if (target !== undefined) {
    if (kind === "scale") return invalid("target", "Scale Targets use a level.");
    if (kind !== "counter" && !Number.isInteger(target)) {
      return invalid("target", "Check and Tag Targets use whole numbers.");
    }
    if (target === 0 && !(kind === "check" && direction === "bad")) {
      return invalid("target", "Only a Check with Direction bad can use a zero Target.");
    }
    if (kind === "check" && target_period === "day" && target > 1) {
      return invalid("target", "A daily Check Target cannot exceed 1.");
    }
  }
  return {
    starts_on,
    kind,
    direction,
    target_milli: target === undefined ? null : toThousandths(target),
    target_level_id: target_level_id ?? null,
    target_period: target_period ?? null,
    schedule: schedule ?? null,
    step_milli: kind === "counter" ? toThousandths(step ?? 1) : null,
  };
}
