import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const INBOX_ID = "00000000-0000-7000-8000-000000000001";
export const INBOX_NAME = "Inbox";

export const PROJECTS_NOT_DELETED_NAME = "projects_active_name";

export const projects = pgTable(
  "projects",
  {
    id: uuid().primaryKey(),
    name: text().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    deleted_at: timestamp({ withTimezone: true }),
  },
  (table) => [
    check("projects_name_not_blank", sql`${table.name} ~ '[^[:space:]]'`),
    check("projects_name_length", sql`char_length(${table.name}) <= 30`),
    uniqueIndex(PROJECTS_NOT_DELETED_NAME)
      .on(sql`lower(${table.name})`)
      .where(sql`${table.deleted_at} is null`),
  ],
);
