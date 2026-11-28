import { and, asc, DrizzleQueryError, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import { json, type JsonBody, type Schema } from "../../http/json";
import { NOTEBOOKS_NOT_DELETED_NAME, notebooks } from "./notebooks.table";
import { trimWhitespace } from "../../lib/text";

const notebookFields = {
  id: notebooks.id,
  name: notebooks.name,
  created_at: notebooks.created_at,
  updated_at: notebooks.updated_at,
};

const notebookSchema = z
  .object({ name: z.string().overwrite(trimWhitespace).min(1).max(20) })
  .strict();

const notebookChangesSchema = notebookSchema.partial();

export async function isNotebookNotDeleted(db: BunSQLDatabase, id: string) {
  const [notebook] = await db
    .select({ id: notebooks.id })
    .from(notebooks)
    .where(and(eq(notebooks.id, id), isNull(notebooks.deleted_at)));

  return notebook !== undefined;
}

export function notebookRoutes(db: BunSQLDatabase) {
  async function findNotebook(id: string) {
    const [notebook] = await db
      .select(notebookFields)
      .from(notebooks)
      .where(and(eq(notebooks.id, id), isNull(notebooks.deleted_at)));

    return notebook ? json<Schema<"Notebook">>(notebook) : notebookNotFound(id);
  }

  return {
    "/notebooks": {
      async GET() {
        const rows = await db
          .select(notebookFields)
          .from(notebooks)
          .where(isNull(notebooks.deleted_at))
          .orderBy(asc(notebooks.created_at), asc(notebooks.id));

        return json<Schema<"Notebook">[]>(rows);
      },
      async POST(request: Request) {
        const input = await readBody(request, notebookSchema);
        if (input instanceof Response) return input;

        return withUniqueName(input.name, async () => {
          const [notebook] = await db
            .insert(notebooks)
            .values({ ...input, id: Bun.randomUUIDv7() })
            .returning(notebookFields);

          return created(notebook!);
        });
      },
    },
    "/notebooks/:id": {
      GET: withNotebookId(findNotebook),
      PUT: withNotebookId(async (id, request) => {
        const input = await readBody(request, notebookSchema);
        if (input instanceof Response) return input;

        return withUniqueName(input.name, async () => {
          const [row] = await db
            .insert(notebooks)
            .values({ ...input, id })
            .onConflictDoUpdate({
              target: notebooks.id,
              set: { name: input.name, updated_at: sql`now()` },
              setWhere: isNull(notebooks.deleted_at),
            })
            .returning({ ...notebookFields, inserted: sql<boolean>`xmax = 0` });

          if (!row) return problem(409, `Notebook ${id} was deleted.`);
          const { inserted, ...notebook } = row;
          return inserted ? created(notebook) : json<Schema<"Notebook">>(notebook);
        });
      }),
      PATCH: withNotebookId(async (id, request) => {
        const changes = await readBody(request, notebookChangesSchema);
        if (changes instanceof Response) return changes;
        if (changes.name === undefined) return findNotebook(id);

        return withUniqueName(changes.name, async () => {
          const [notebook] = await db
            .update(notebooks)
            .set({ ...changes, updated_at: sql`now()` })
            .where(and(eq(notebooks.id, id), isNull(notebooks.deleted_at)))
            .returning(notebookFields);

          if (!notebook) return notebookNotFound(id);
          return json<Schema<"Notebook">>(notebook);
        });
      }),
      DELETE: withNotebookId(async (id) => {
        const [notebook] = await db
          .update(notebooks)
          .set({ deleted_at: sql`now()` })
          .where(and(eq(notebooks.id, id), isNull(notebooks.deleted_at)))
          .returning({ id: notebooks.id });

        if (!notebook) return notebookNotFound(id);
        return new Response(null, { status: 204 });
      }),
    },
  };
}

async function withUniqueName(name: string, write: () => Promise<Response>) {
  try {
    return await write();
  } catch (error) {
    if (!violatesUniqueNotebookName(error)) throw error;
    return problem(409, `A notebook named ${name} already exists.`);
  }
}

function violatesUniqueNotebookName(error: unknown) {
  if (!(error instanceof DrizzleQueryError)) return false;
  const cause = error.cause as { constraint?: unknown } | undefined;
  return cause?.constraint === NOTEBOOKS_NOT_DELETED_NAME;
}

type NotebookRequest = Bun.BunRequest<"/notebooks/:id">;

function withNotebookId(handle: (id: string, request: NotebookRequest) => Promise<Response>) {
  return (request: NotebookRequest) => {
    const id = z.uuidv7().safeParse(request.params.id);
    if (!id.success) return problem(400, "Notebook ID must be a UUIDv7.");
    return handle(id.data, request);
  };
}

function created(notebook: JsonBody<Schema<"Notebook">>) {
  return json<Schema<"Notebook">>(notebook, {
    status: 201,
    headers: { location: `/notebooks/${notebook.id}` },
  });
}

export function notebookNotFound(id: string) {
  return problem(404, `Notebook ${id} does not exist.`);
}
