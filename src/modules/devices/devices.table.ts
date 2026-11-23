import { sql } from "drizzle-orm";
import { check, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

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
