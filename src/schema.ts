import { sql } from "drizzle-orm";
import {
  check,
  index,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { NOTE_DATE_PRECISIONS } from "./partial-date";

export const taskStatus = pgEnum("task_status", ["todo", "doing", "done"]);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid().primaryKey(),
    title: text().notNull(),
    description: text(),
    status: taskStatus().notNull().default("todo"),
    priority: smallint().notNull().default(3),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deleted_at: timestamp({ withTimezone: true }),
  },
  (table) => [
    check("tasks_title_not_blank", sql`${table.title} ~ '[^[:space:]]'`),
    check("tasks_title_length", sql`char_length(${table.title}) <= 200`),
    check("tasks_description_length", sql`char_length(${table.description}) <= 10000`),
    check("tasks_priority_range", sql`${table.priority} between 1 and 5`),
  ],
);

export const NOTEBOOKS_ACTIVE_NAME = "notebooks_active_name";

export const notebooks = pgTable(
  "notebooks",
  {
    id: uuid().primaryKey(),
    name: text().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deleted_at: timestamp({ withTimezone: true }),
  },
  (table) => [
    check("notebooks_name_not_blank", sql`${table.name} ~ '[^[:space:]]'`),
    check("notebooks_name_length", sql`char_length(${table.name}) <= 20`),
    uniqueIndex(NOTEBOOKS_ACTIVE_NAME)
      .on(sql`lower(${table.name})`)
      .where(sql`${table.deleted_at} is null`),
  ],
);

export const noteDatePrecision = pgEnum("note_date_precision", NOTE_DATE_PRECISIONS);

export const notes = pgTable(
  "notes",
  {
    id: uuid().primaryKey(),
    notebook_id: uuid()
      .notNull()
      .references(() => notebooks.id),
    content: text().notNull(),
    date: timestamp({ mode: "string" }).notNull(),
    date_precision: noteDatePrecision().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deleted_at: timestamp({ withTimezone: true }),
  },
  (table) => [
    check("notes_content_not_blank", sql`${table.content} ~ '[^[:space:]]'`),
    check("notes_content_length", sql`char_length(${table.content}) <= 10000`),
    check(
      "notes_date_truncated",
      sql`date_trunc(${table.date_precision}::text, ${table.date}) = ${table.date}`,
    ),
    index("notes_timeline")
      .on(table.notebook_id, table.date, table.date_precision, table.created_at, table.id)
      .where(sql`${table.deleted_at} is null`),
  ],
);

export const devices = pgTable(
  "devices",
  {
    id: uuid().primaryKey(),
    name: text().notNull(),
    token_hash: text().notNull().unique(),
    user_agent: text(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    last_used_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("devices_name_not_blank", sql`${table.name} ~ '[^[:space:]]'`),
    check("devices_name_length", sql`char_length(${table.name}) <= 50`),
  ],
);
