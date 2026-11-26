import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { readBody } from "../../http/body";
import { isActiveNotebook, notebookNotFound } from "../notebooks/notebooks.routes";
import {
  formatPartialDate,
  isInFuture,
  isRealMoment,
  parsePartialDate,
  type StoredDate,
} from "../../lib/partial-date";
import { problem } from "../../http/problem";
import { json, type Schema } from "../../http/json";
import { notes } from "./notes.table";
import { trimWhitespace } from "../../lib/text";

const PAGE_SIZE = 50;

const noteDate = z.string().transform((text, context) => {
  const stored = parsePartialDate(text);
  if (!stored) {
    context.issues.push({
      code: "custom",
      input: text,
      message:
        "Must be a real date in the format YYYY, YYYY-MM, YYYY-MM-DD, YYYY-MM-DDTHH, or YYYY-MM-DDTHH:MM.",
    });
    return z.NEVER;
  }
  if (isInFuture(stored)) {
    context.issues.push({ code: "custom", input: text, message: "Must not be in the future." });
    return z.NEVER;
  }
  return stored;
});

const newNoteSchema = z
  .object({
    notebook_id: z.uuidv7(),
    content: z.string().overwrite(trimWhitespace).min(1).max(10_000),
    date: noteDate,
  })
  .strict();

const noteChangesSchema = newNoteSchema.partial();

const storedNoteFields = {
  id: notes.id,
  notebook_id: notes.notebook_id,
  content: notes.content,
  date: notes.date,
  date_precision: notes.date_precision,
  created_at: notes.created_at,
  updated_at: notes.updated_at,
};

type StoredNote = StoredDate & {
  id: string;
  notebook_id: string;
  content: string;
  created_at: Date;
  updated_at: Date;
};

export function noteRoutes(db: BunSQLDatabase) {
  async function findNote(id: string) {
    const [note] = await db
      .select(storedNoteFields)
      .from(notes)
      .where(and(eq(notes.id, id), isNull(notes.deleted_at)));

    return note ? json<Schema<"Note">>(toApi(note)) : noteNotFound(id);
  }

  async function rejectInactiveNotebook(notebookId: string | undefined) {
    if (notebookId === undefined || (await isActiveNotebook(db, notebookId))) return undefined;
    return problem(400, "The request body is invalid.", {
      errors: [{ pointer: "#/notebook_id", detail: "Must be an active notebook." }],
    });
  }

  return {
    "/notes": {
      async GET(request: Request) {
        const params = new URL(request.url).searchParams;
        const notebookId = z.uuidv7().safeParse(params.get("notebook"));
        if (!notebookId.success) {
          return problem(400, "The notebook query parameter must be a Notebook UUIDv7.");
        }
        if (!(await isActiveNotebook(db, notebookId.data))) {
          return notebookNotFound(notebookId.data);
        }

        const cursorParam = params.get("cursor");
        const cursor = cursorParam === null ? undefined : decodeCursor(cursorParam);
        if (cursor === null) return problem(400, "The cursor is invalid.");

        const rows = await db
          .select({
            ...storedNoteFields,
            exact_created_at: sql<string>`to_char(${notes.created_at} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
          })
          .from(notes)
          .where(
            and(
              eq(notes.notebook_id, notebookId.data),
              isNull(notes.deleted_at),
              cursor &&
                sql`(${notes.date}, ${notes.date_precision}, ${notes.created_at}, ${notes.id}) < (${cursor.date}::timestamp, ${cursor.date_precision}::note_date_precision, ${cursor.created_at}::timestamptz, ${cursor.id}::uuid)`,
            ),
          )
          .orderBy(
            desc(notes.date),
            desc(notes.date_precision),
            desc(notes.created_at),
            desc(notes.id),
          )
          .limit(PAGE_SIZE + 1);

        const page = rows.slice(0, PAGE_SIZE);
        const headers = new Headers();
        const last = page.at(-1);
        if (rows.length > PAGE_SIZE && last) {
          headers.set(
            "link",
            `</notes?notebook=${notebookId.data}&cursor=${encodeCursor(last)}>; rel="next"`,
          );
        }

        return json<Schema<"Note">[]>(page.map(toApi), { headers });
      },
      async POST(request: Request) {
        const input = await readBody(request, newNoteSchema);
        if (input instanceof Response) return input;
        const rejection = await rejectInactiveNotebook(input.notebook_id);
        if (rejection) return rejection;

        const [note] = await db
          .insert(notes)
          .values({ ...newNoteColumns(input), id: Bun.randomUUIDv7() })
          .returning(storedNoteFields);

        return created(note!);
      },
    },
    "/notes/:id": {
      GET: withNoteId(findNote),
      PUT: withNoteId(async (id, request) => {
        const input = await readBody(request, newNoteSchema);
        if (input instanceof Response) return input;
        const rejection = await rejectInactiveNotebook(input.notebook_id);
        if (rejection) return rejection;

        const columns = newNoteColumns(input);
        const [row] = await db
          .insert(notes)
          .values({ ...columns, id })
          .onConflictDoUpdate({
            target: notes.id,
            set: { ...columns, updated_at: sql`now()` },
            setWhere: isNull(notes.deleted_at),
          })
          .returning({ ...storedNoteFields, inserted: sql<boolean>`xmax = 0` });

        if (!row) return problem(409, `Note ${id} was deleted.`);
        const { inserted, ...note } = row;
        return inserted ? created(note) : json<Schema<"Note">>(toApi(note));
      }),
      PATCH: withNoteId(async (id, request) => {
        const changes = await readBody(request, noteChangesSchema);
        if (changes instanceof Response) return changes;
        if (Object.keys(changes).length === 0) return findNote(id);
        const rejection = await rejectInactiveNotebook(changes.notebook_id);
        if (rejection) return rejection;

        const [note] = await db
          .update(notes)
          .set({ ...changedColumns(changes), updated_at: sql`now()` })
          .where(and(eq(notes.id, id), isNull(notes.deleted_at)))
          .returning(storedNoteFields);

        if (!note) return noteNotFound(id);
        return json<Schema<"Note">>(toApi(note));
      }),
      DELETE: withNoteId(async (id) => {
        const [note] = await db
          .update(notes)
          .set({ deleted_at: sql`now()` })
          .where(and(eq(notes.id, id), isNull(notes.deleted_at)))
          .returning({ id: notes.id });

        if (!note) return noteNotFound(id);
        return new Response(null, { status: 204 });
      }),
    },
  };
}

function newNoteColumns({ notebook_id, content, date }: z.output<typeof newNoteSchema>) {
  return { notebook_id, content, ...date };
}

function changedColumns({ notebook_id, content, date }: z.output<typeof noteChangesSchema>) {
  return { notebook_id, content, ...date };
}

function toApi(note: StoredNote) {
  return {
    id: note.id,
    notebook_id: note.notebook_id,
    content: note.content,
    date: formatPartialDate(note),
    created_at: note.created_at,
    updated_at: note.updated_at,
  };
}

interface Cursor extends StoredDate {
  created_at: string;
  id: string;
}

// The exact creation instant keeps microseconds, which a JavaScript Date would drop.
const EXACT_UTC_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;

const cursorSchema = z.tuple([z.string(), z.string(), z.uuidv7()]);

function encodeCursor(note: StoredNote & { exact_created_at: string }) {
  const values = [formatPartialDate(note), note.exact_created_at, note.id];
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
  const [date, createdAt, id] = parsed.data;

  const stored = parsePartialDate(date);
  if (!stored || !isExactUtcInstant(createdAt)) return null;
  return { ...stored, created_at: createdAt, id };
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

type NoteRequest = Bun.BunRequest<"/notes/:id">;

function withNoteId(handle: (id: string, request: NoteRequest) => Promise<Response>) {
  return (request: NoteRequest) => {
    const id = z.uuidv7().safeParse(request.params.id);
    if (!id.success) return problem(400, "Note ID must be a UUIDv7.");
    return handle(id.data, request);
  };
}

function created(note: StoredNote) {
  return json<Schema<"Note">>(toApi(note), {
    status: 201,
    headers: { location: `/notes/${note.id}` },
  });
}

function noteNotFound(id: string) {
  return problem(404, `Note ${id} does not exist.`);
}
