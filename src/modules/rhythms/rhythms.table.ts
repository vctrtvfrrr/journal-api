import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Schema } from "../../http/json";

export const rhythmKind = pgEnum("rhythm_kind", ["check", "counter", "scale", "tag"]);
export const rhythmDirection = pgEnum("rhythm_direction", ["good", "bad"]);
export const rhythmTargetPeriod = pgEnum("rhythm_target_period", [
  "day",
  "week",
  "month",
  "quarter",
  "semester",
  "year",
]);

export const MAX_RHYTHM_MILLI = 999_999_999_999;

export const rhythms = pgTable(
  "rhythms",
  {
    id: uuid().primaryKey(),
    kind: rhythmKind().notNull(),
    name: text().notNull(),
    unit_singular: text(),
    unit_plural: text(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique().on(table.id, table.kind),
    check("rhythms_name_length", sql`char_length(${table.name}) between 1 and 40`),
    check(
      "rhythms_counter_unit",
      sql`(${table.kind} = 'counter' and ${table.unit_singular} is not null and ${table.unit_plural} is not null)
        or (${table.kind} <> 'counter' and ${table.unit_singular} is null and ${table.unit_plural} is null)`,
    ),
    check(
      "rhythms_unit_label_length",
      sql`char_length(${table.unit_singular}) between 1 and 20 and char_length(${table.unit_plural}) between 1 and 20`,
    ),
  ],
);

export const rhythmValues = pgTable(
  "rhythm_values",
  {
    rhythm_id: uuid().notNull(),
    kind: rhythmKind().notNull(),
    id: uuid().notNull(),
    label: text().notNull(),
    position: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.id] }),
    foreignKey({
      columns: [table.rhythm_id, table.kind],
      foreignColumns: [rhythms.id, rhythms.kind],
    }).onDelete("cascade"),
    unique().on(table.rhythm_id, table.position),
    check("rhythm_values_catalog_kind", sql`${table.kind} in ('scale', 'tag')`),
    check("rhythm_values_label_length", sql`char_length(${table.label}) between 1 and 20`),
    check("rhythm_values_position_positive", sql`${table.position} > 0`),
  ],
);

export const rhythmVersions = pgTable(
  "rhythm_versions",
  {
    rhythm_id: uuid().notNull(),
    starts_on: date({ mode: "string" }).notNull(),
    kind: rhythmKind().notNull(),
    direction: rhythmDirection(),
    target_milli: bigint({ mode: "number" }),
    target_level_id: uuid(),
    target_period: rhythmTargetPeriod(),
    schedule: jsonb().$type<Schema<"RhythmSchedule">>(),
    step_milli: bigint({ mode: "number" }),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.starts_on] }),
    foreignKey({
      columns: [table.rhythm_id, table.kind],
      foreignColumns: [rhythms.id, rhythms.kind],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.rhythm_id, table.target_level_id],
      foreignColumns: [rhythmValues.rhythm_id, rhythmValues.id],
    }),
    check(
      "rhythm_versions_direction_by_kind",
      sql`(${table.kind} = 'tag') = (${table.direction} is null)`,
    ),
    check(
      "rhythm_versions_step_by_kind",
      sql`(${table.kind} = 'counter') = (${table.step_milli} is not null)`,
    ),
    check(
      "rhythm_versions_step_range",
      sql`${table.step_milli} between 1 and ${sql.raw(String(MAX_RHYTHM_MILLI))}`,
    ),
    check(
      "rhythm_versions_target_range",
      sql`${table.target_milli} between 0 and ${sql.raw(String(MAX_RHYTHM_MILLI))}`,
    ),
    check(
      "rhythm_versions_target_shape",
      sql`(${table.target_period} is null and ${table.target_milli} is null and ${table.target_level_id} is null)
        or (${table.target_period} is not null and (
          (${table.kind} = 'scale' and ${table.target_period} = 'day' and ${table.target_level_id} is not null and ${table.target_milli} is null)
          or (${table.kind} <> 'scale' and ${table.target_level_id} is null and ${table.target_milli} is not null)
        ))`,
    ),
    check(
      "rhythm_versions_target_amount_by_kind",
      sql`${table.target_milli} is null or (
        (${table.kind} = 'counter' and ${table.target_milli} > 0)
        or (${table.kind} = 'tag' and ${table.target_milli} > 0 and ${table.target_milli} % 1000 = 0)
        or (${table.kind} = 'check' and ${table.target_milli} % 1000 = 0
          and (${table.target_milli} > 0 or ${table.direction} = 'bad')
          and (${table.target_period} <> 'day' or ${table.target_milli} <= 1000))
      )`,
    ),
  ],
);

export const rhythmPauses = pgTable(
  "rhythm_pauses",
  {
    rhythm_id: uuid()
      .notNull()
      .references(() => rhythms.id, { onDelete: "cascade" }),
    id: uuid().notNull(),
    starts_on: date({ mode: "string" }).notNull(),
    ends_on: date({ mode: "string" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.id] }),
    index().on(table.rhythm_id, table.starts_on),
    check("rhythm_pauses_interval", sql`${table.starts_on} <= ${table.ends_on}`),
  ],
);

export const rhythmEndedPeriods = pgTable(
  "rhythm_ended_periods",
  {
    rhythm_id: uuid()
      .notNull()
      .references(() => rhythms.id, { onDelete: "cascade" }),
    starts_on: date({ mode: "string" }).notNull(),
    ends_on: date({ mode: "string" }),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.starts_on] }),
    uniqueIndex("rhythm_ended_periods_one_open")
      .on(table.rhythm_id)
      .where(sql`${table.ends_on} is null`),
    check("rhythm_ended_periods_interval", sql`${table.starts_on} <= ${table.ends_on}`),
  ],
);

export const rhythmEntries = pgTable(
  "rhythm_entries",
  {
    rhythm_id: uuid().notNull(),
    date: date({ mode: "string" }).notNull(),
    type: rhythmKind().notNull(),
    amount_milli: bigint({ mode: "number" }),
    level_id: uuid(),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.date] }),
    unique().on(table.rhythm_id, table.date, table.type),
    foreignKey({
      columns: [table.rhythm_id, table.type],
      foreignColumns: [rhythms.id, rhythms.kind],
    }).onDelete("restrict"),
    foreignKey({
      columns: [table.rhythm_id, table.level_id],
      foreignColumns: [rhythmValues.rhythm_id, rhythmValues.id],
    }),
    check(
      "rhythm_entries_amount_by_kind",
      sql`(${table.type} = 'counter') = (${table.amount_milli} is not null)`,
    ),
    check(
      "rhythm_entries_level_by_kind",
      sql`(${table.type} = 'scale') = (${table.level_id} is not null)`,
    ),
    check(
      "rhythm_entries_amount_range",
      sql`${table.amount_milli} between 1 and ${sql.raw(String(MAX_RHYTHM_MILLI))}`,
    ),
  ],
);

export const rhythmMarks = pgTable(
  "rhythm_marks",
  {
    rhythm_id: uuid().notNull(),
    date: date({ mode: "string" }).notNull(),
    type: rhythmKind().notNull().default("tag"),
    value_id: uuid().notNull(),
    count: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.date, table.value_id] }),
    foreignKey({
      columns: [table.rhythm_id, table.date, table.type],
      foreignColumns: [rhythmEntries.rhythm_id, rhythmEntries.date, rhythmEntries.type],
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.rhythm_id, table.value_id],
      foreignColumns: [rhythmValues.rhythm_id, rhythmValues.id],
    }),
    check("rhythm_marks_tag_only", sql`${table.type} = 'tag'`),
    check("rhythm_marks_count_positive", sql`${table.count} > 0`),
  ],
);

export const rhythmNotes = pgTable(
  "rhythm_notes",
  {
    rhythm_id: uuid()
      .notNull()
      .references(() => rhythms.id, { onDelete: "restrict" }),
    date: date({ mode: "string" }).notNull(),
    text: text().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.rhythm_id, table.date] }),
    check("rhythm_notes_text_length", sql`char_length(${table.text}) between 1 and 500`),
  ],
);
