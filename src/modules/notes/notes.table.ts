import { sql } from "drizzle-orm";
import { check, index, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { NOTE_DATE_PRECISIONS, type StoredDate } from "../../lib/partial-date";
import { notebooks } from "../notebooks/notebooks.table";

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

export const storedNoteFields = {
  id: notes.id,
  notebook_id: notes.notebook_id,
  content: notes.content,
  date: notes.date,
  date_precision: notes.date_precision,
  created_at: notes.created_at,
  updated_at: notes.updated_at,
};

export type StoredNote = StoredDate & {
  id: string;
  notebook_id: string;
  content: string;
  created_at: Date;
  updated_at: Date;
};
