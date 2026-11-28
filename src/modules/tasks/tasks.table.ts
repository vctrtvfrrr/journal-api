import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  check,
  index,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const taskStatus = pgEnum("task_status", ["todo", "doing", "done"]);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid().primaryKey(),
    parent_id: uuid().references((): AnyPgColumn => tasks.id),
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
    check("tasks_not_own_parent", sql`${table.parent_id} <> ${table.id}`),
    index("tasks_parent_id_idx").on(table.parent_id),
  ],
);
