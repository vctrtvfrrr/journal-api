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
import { datePrecision } from "../../db/date-precision";
import { INBOX_ID, projects } from "../projects/projects.table";

export const taskStatus = pgEnum("task_status", ["todo", "doing", "done"]);

export const tasks = pgTable(
  "tasks",
  {
    id: uuid().primaryKey(),
    project_id: uuid()
      .notNull()
      .default(INBOX_ID)
      .references(() => projects.id),
    parent_id: uuid().references((): AnyPgColumn => tasks.id),
    title: text().notNull(),
    description: text(),
    status: taskStatus().notNull().default("todo"),
    priority: smallint().notNull().default(3),
    date: timestamp({ mode: "string" }),
    date_precision: datePrecision(),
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
    check(
      "tasks_date_with_precision",
      sql`(${table.date} is null) = (${table.date_precision} is null)`,
    ),
    check(
      "tasks_date_truncated",
      sql`date_trunc(${table.date_precision}::text, ${table.date}) = ${table.date}`,
    ),
    index("tasks_parent_id_idx").on(table.parent_id),
    index("tasks_project_id_idx").on(table.project_id),
  ],
);
