import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export const NOTEBOOKS_NOT_DELETED_NAME = "notebooks_active_name";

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
    uniqueIndex(NOTEBOOKS_NOT_DELETED_NAME)
      .on(sql`lower(${table.name})`)
      .where(sql`${table.deleted_at} is null`),
  ],
);
