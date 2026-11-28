import { type AnyColumn, type SQL, sql } from "drizzle-orm";
import { pgEnum } from "drizzle-orm/pg-core";
import { DATE_PRECISIONS } from "../lib/partial-date";

export const datePrecision = pgEnum("note_date_precision", DATE_PRECISIONS);

export function periodEndsAfter(date: AnyColumn, precision: AnyColumn, start: string): SQL {
  return sql`${date} + ('1 ' || ${precision})::interval > ${start}::timestamp`;
}
