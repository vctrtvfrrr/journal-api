import { and, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { readBody } from "../../http/body";
import { isNotebookNotDeleted, notebookNotFound } from "../notebooks/notebooks.routes";
import { formatPartialDate, isInFuture, parsePartialDate } from "../../lib/partial-date";
import { problem } from "../../http/problem";
import { json, type Schema } from "../../http/json";
import { notes, type StoredNote, storedNoteFields } from "./notes.table";
import { parseCursor, parseFilters, readTimeline } from "./timeline";
import { trimWhitespace } from "../../lib/text";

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

export function noteRoutes(db: BunSQLDatabase) {
  async function findNote(id: string) {
    const [note] = await db
      .select(storedNoteFields)
      .from(notes)
      .where(and(eq(notes.id, id), isNull(notes.deleted_at)));

    return note ? json<Schema<"Note">>(toApi(note)) : noteNotFound(id);
  }

  async function rejectMissingOrDeletedNotebook(notebookId: string | undefined) {
    if (notebookId === undefined || (await isNotebookNotDeleted(db, notebookId))) return undefined;
    return problem(422, "The Notebook cannot be used.", {
      errors: [
        {
          pointer: "#/notebook_id",
          detail: `Notebook ${notebookId} does not exist or was deleted.`,
        },
      ],
    });
  }

  async function noteStatus(id: string) {
    const [note] = await db
      .select({ deleted: sql<boolean>`${notes.deleted_at} is not null` })
      .from(notes)
      .where(eq(notes.id, id));

    if (!note) return "missing";
    return note.deleted ? "deleted" : "not-deleted";
  }

  return {
    "/notes": {
      async GET(request: Request) {
        const params = new URL(request.url).searchParams;
        const notebookId = z.uuidv7().safeParse(params.get("notebook"));
        if (!notebookId.success) {
          return problem(400, "The notebook query parameter must be a Notebook UUIDv7.");
        }
        if (!(await isNotebookNotDeleted(db, notebookId.data))) {
          return notebookNotFound(notebookId.data);
        }

        const filters = parseFilters(params, notebookId.data);
        if (filters instanceof Response) return filters;
        const cursorParam = params.get("cursor");
        const cursor = cursorParam === null ? undefined : parseCursor(cursorParam, filters);
        if (cursor instanceof Response) return cursor;

        const page = await readTimeline(db, filters, cursor);
        const headers = new Headers();
        if (page.link) headers.set("link", page.link);
        return json<Schema<"Note">[]>(page.notes.map(toApi), { headers });
      },
      async POST(request: Request) {
        const input = await readBody(request, newNoteSchema);
        if (input instanceof Response) return input;
        const rejection = await rejectMissingOrDeletedNotebook(input.notebook_id);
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
        if ((await noteStatus(id)) === "deleted") return noteDeleted(id);
        const rejection = await rejectMissingOrDeletedNotebook(input.notebook_id);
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

        if (!row) return noteDeleted(id);
        const { inserted, ...note } = row;
        return inserted ? created(note) : json<Schema<"Note">>(toApi(note));
      }),
      PATCH: withNoteId(async (id, request) => {
        const changes = await readBody(request, noteChangesSchema);
        if (changes instanceof Response) return changes;
        if (Object.keys(changes).length === 0) return findNote(id);
        if ((await noteStatus(id)) !== "not-deleted") return noteNotFound(id);
        const rejection = await rejectMissingOrDeletedNotebook(changes.notebook_id);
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

function noteDeleted(id: string) {
  return problem(409, `Note ${id} was deleted.`);
}
