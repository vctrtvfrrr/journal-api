import { type SQL, type SQLWrapper, and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { problem } from "../../http/problem";
import {
  formatPartialDate,
  isRealMoment,
  lastMinuteOf,
  parsePartialDate,
  type StoredDate,
} from "../../lib/partial-date";
import { trimWhitespace } from "../../lib/text";
import { notes, type StoredNote, storedNoteFields } from "./notes.table";

const PAGE_SIZE = 50;

type Direction = "next" | "prev";

interface TimelineKey extends StoredDate {
  created_at: string;
  id: string;
}

interface Cursor extends TimelineKey {
  direction: Direction;
  filters: string;
}

interface Filters {
  notebookId: string;
  search?: string;
  from?: string;
  to?: StoredDate;
  linkParams: URLSearchParams;
  fingerprint: string;
}

export interface TimelinePage {
  notes: StoredNote[];
  link?: string;
}

const searchSchema = z.string().overwrite(trimWhitespace).min(1).max(200).optional();

export function parseFilters(params: URLSearchParams, notebookId: string): Filters | Response {
  const search = searchSchema.safeParse(params.get("q") ?? undefined);
  if (!search.success) {
    return problem(400, "The q query parameter must have 1 to 200 characters.");
  }

  const bounds: { from?: StoredDate; to?: StoredDate } = {};
  for (const name of ["from", "to"] as const) {
    const text = params.get(name);
    if (text === null) continue;
    const bound = parsePartialDate(text);
    if (!bound) {
      return problem(
        400,
        `The ${name} query parameter must be a Partial Date that exists, such as 2025-03.`,
      );
    }
    bounds[name] = bound;
  }
  if (bounds.from && bounds.to && bounds.from.date > lastMinuteOf(bounds.to)) {
    return problem(400, "The from query parameter must not start after the end of to.");
  }

  const linkParams = new URLSearchParams({ notebook: notebookId });
  for (const name of ["q", "from", "to"]) {
    const value = params.get(name);
    if (value !== null) linkParams.set(name, value);
  }
  return {
    notebookId,
    search: search.data,
    from: bounds.from?.date,
    to: bounds.to,
    linkParams,
    fingerprint: fingerprintOf([search.data ?? null, params.get("from"), params.get("to")]),
  };
}

export function parseCursor(text: string, filters: Filters): Cursor | Response {
  const cursor = decodeCursor(text);
  if (!cursor) return problem(400, "The cursor is invalid.");
  if (cursor.filters !== filters.fingerprint) {
    return problem(400, "The cursor belongs to a page with different q, from or to.");
  }
  return cursor;
}

export async function readTimeline(
  db: BunSQLDatabase,
  filters: Filters,
  cursor: Cursor | undefined,
): Promise<TimelinePage> {
  const matching = and(
    eq(notes.notebook_id, filters.notebookId),
    isNull(notes.deleted_at),
    filters.search === undefined
      ? undefined
      : sql`strpos(${folded(notes.content)}, ${folded(filters.search)}) > 0`,
    filters.from === undefined
      ? undefined
      : sql`${notes.date} + ('1 ' || ${notes.date_precision})::interval > ${filters.from}::timestamp`,
  );
  const direction = cursor?.direction ?? "next";
  const anchor = cursor ?? (filters.to && keyAfterLastMinuteOf(filters.to));
  const order = direction === "next" ? desc : asc;

  const rows = await db
    .select({ ...storedNoteFields, exact_created_at: exactCreatedAt })
    .from(notes)
    .where(and(matching, anchor && beyond(direction, anchor)))
    .orderBy(
      order(notes.date),
      order(notes.date_precision),
      order(notes.created_at),
      order(notes.id),
    )
    .limit(PAGE_SIZE + 1);

  const inDirection = rows.slice(0, PAGE_SIZE);
  const farthest = inDirection.at(-1);
  const nearest = inDirection[0];
  const links: Partial<Record<Direction, TimelineKey>> = {};
  if (rows.length > PAGE_SIZE && farthest) links[direction] = keyOf(farthest);

  const backAnchor = nearest ? keyOf(nearest) : anchor;
  const back = opposite(direction);
  if (backAnchor) {
    const [existing] = await db
      .select({ id: notes.id })
      .from(notes)
      .where(and(matching, beyond(back, backAnchor)))
      .limit(1);
    if (existing) links[back] = backAnchor;
  }

  const page = direction === "next" ? inDirection : inDirection.toReversed();
  return { notes: page, link: linkHeader(filters, links) };
}

function opposite(direction: Direction): Direction {
  return direction === "next" ? "prev" : "next";
}

function beyond(direction: Direction, key: TimelineKey): SQL {
  const noteKey = sql`(${notes.date}, ${notes.date_precision}, ${notes.created_at}, ${notes.id})`;
  const anchorKey = sql`(${key.date}::timestamp, ${key.date_precision}::note_date_precision, ${key.created_at}::timestamptz, ${key.id}::uuid)`;
  return direction === "next" ? sql`${noteKey} < ${anchorKey}` : sql`${noteKey} > ${anchorKey}`;
}

// Sorts after every Note dated up to the last minute of `to` and before every later Note,
// so `to` works as the anchor of a first page and the Timeline can page up past it.
function keyAfterLastMinuteOf(to: StoredDate): TimelineKey {
  return {
    date: lastMinuteOf(to),
    date_precision: "minute",
    created_at: "9999-12-31T23:59:59.999999Z",
    id: "ffffffff-ffff-ffff-ffff-ffffffffffff",
  };
}

// Strips the combining diacritical marks (U+0300 to U+036F) before lowercasing, so "CAFÉ" folds to
// "cafe" even under a database locale whose lower() leaves non-ASCII letters unchanged.
function folded(text: SQLWrapper | string) {
  return sql`lower(regexp_replace(normalize(${text}, NFD), '[\u0300-\u036f]', '', 'g'))`;
}

// The exact creation instant keeps microseconds, which a JavaScript Date would drop.
const exactCreatedAt = sql<string>`to_char(${notes.created_at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function keyOf(row: StoredNote & { exact_created_at: string }): TimelineKey {
  return {
    date: row.date,
    date_precision: row.date_precision,
    created_at: row.exact_created_at,
    id: row.id,
  };
}

function linkHeader(filters: Filters, links: Partial<Record<Direction, TimelineKey>>) {
  const entries = (["next", "prev"] as const).flatMap((direction) => {
    const key = links[direction];
    if (!key) return [];
    const params = new URLSearchParams(filters.linkParams);
    params.set("cursor", encodeCursor({ ...key, direction, filters: filters.fingerprint }));
    return [`</notes?${params}>; rel="${direction}"`];
  });
  return entries.length > 0 ? entries.join(", ") : undefined;
}

function fingerprintOf(values: unknown[]) {
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(values)).digest("hex").slice(0, 8);
}

const EXACT_UTC_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;

const cursorSchema = z.tuple([
  z.enum(["next", "prev"]),
  z.string(),
  z.string(),
  z.uuid(),
  z.string(),
]);

function encodeCursor(cursor: Cursor) {
  const values = [
    cursor.direction,
    formatPartialDate(cursor),
    cursor.created_at,
    cursor.id,
    cursor.filters,
  ];
  return Buffer.from(JSON.stringify(values)).toString("base64url");
}

function decodeCursor(text: string): Cursor | null {
  let values: unknown;
  try {
    values = JSON.parse(Buffer.from(text, "base64url").toString());
  } catch {
    return null;
  }

  const parsed = cursorSchema.safeParse(values);
  if (!parsed.success) return null;
  const [direction, date, createdAt, id, filters] = parsed.data;

  const stored = parsePartialDate(date);
  if (!stored || !isExactUtcInstant(createdAt)) return null;
  return { ...stored, created_at: createdAt, id, direction, filters };
}

function isExactUtcInstant(text: string) {
  const match = EXACT_UTC_INSTANT.exec(text);
  if (!match) return false;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  return isRealMoment({
    year: year!,
    month: month!,
    day: day!,
    hour: hour!,
    minute: minute!,
    second: second!,
  });
}
