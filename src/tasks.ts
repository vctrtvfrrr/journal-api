import { and, asc, desc, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { createInsertSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { readBody } from "./body";
import { problem } from "./problem";
import { tasks } from "./schema";

const { deleted_at: _, ...taskFields } = getColumns(tasks);

const writableFields = { title: true, description: true, status: true, priority: true } as const;

// PostgreSQL's [:space:] (used by tasks_title_not_blank) also matches U+0085, which String.trim() keeps.
const EDGE_WHITESPACE = /^[\s\u0085]+|[\s\u0085]+$/g;

function trimWhitespace(text: string) {
  return text.replace(EDGE_WHITESPACE, "");
}

const fieldRules = {
  title: (schema: z.ZodString) => schema.overwrite(trimWhitespace).min(1).max(200),
  description: (schema: z.ZodString) =>
    schema
      .overwrite(trimWhitespace)
      .max(10_000)
      .transform((description) => description || null),
  priority: (schema: z.ZodInt) => schema.min(1).max(5),
};

const newTaskSchema = createInsertSchema(tasks, fieldRules).pick(writableFields).strict();
const taskChangesSchema = createUpdateSchema(tasks, fieldRules).pick(writableFields).strict();

export function taskRoutes(db: BunSQLDatabase) {
  async function findTask(id: string) {
    const [task] = await db
      .select(taskFields)
      .from(tasks)
      .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)));

    return task ? Response.json(task) : taskNotFound(id);
  }

  return {
    "/tasks": {
      async GET() {
        const rows = await db
          .select(taskFields)
          .from(tasks)
          .where(isNull(tasks.deleted_at))
          .orderBy(asc(tasks.priority), desc(tasks.created_at), asc(tasks.id));

        return Response.json(rows);
      },
      async POST(request: Request) {
        const input = await readBody(request, newTaskSchema);
        if (input instanceof Response) return input;

        const [task] = await db
          .insert(tasks)
          .values({ ...input, id: Bun.randomUUIDv7() })
          .returning(taskFields);

        return created(task!);
      },
    },
    "/tasks/:id": {
      GET: withTaskId(findTask),
      PUT: withTaskId(async (id, request) => {
        const input = await readBody(request, newTaskSchema);
        if (input instanceof Response) return input;

        const [row] = await db
          .insert(tasks)
          .values({ ...input, id })
          .onConflictDoUpdate({
            target: tasks.id,
            set: {
              title: input.title,
              description: input.description ?? null,
              status: input.status ?? sql`default`,
              priority: input.priority ?? sql`default`,
              updated_at: sql`now()`,
            },
            setWhere: isNull(tasks.deleted_at),
          })
          .returning({ ...taskFields, inserted: sql<boolean>`xmax = 0` });

        if (!row) return problem(409, `Task ${id} was deleted.`);
        const { inserted, ...task } = row;
        return inserted ? created(task) : Response.json(task);
      }),
      PATCH: withTaskId(async (id, request) => {
        const changes = await readBody(request, taskChangesSchema);
        if (changes instanceof Response) return changes;
        if (Object.keys(changes).length === 0) return findTask(id);

        const [task] = await db
          .update(tasks)
          .set({ ...changes, updated_at: sql`now()` })
          .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)))
          .returning(taskFields);

        if (!task) return taskNotFound(id);
        return Response.json(task);
      }),
      DELETE: withTaskId(async (id) => {
        const [task] = await db
          .update(tasks)
          .set({ deleted_at: sql`now()` })
          .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)))
          .returning({ id: tasks.id });

        if (!task) return taskNotFound(id);
        return new Response(null, { status: 204 });
      }),
    },
  };
}

type TaskRequest = Bun.BunRequest<"/tasks/:id">;

function withTaskId(handle: (id: string, request: TaskRequest) => Promise<Response>) {
  return (request: TaskRequest) => {
    const id = z.uuid().safeParse(request.params.id);
    if (!id.success) return problem(400, "Task ID must be a UUID.");
    return handle(id.data, request);
  };
}

function created(task: { id: string }) {
  return Response.json(task, { status: 201, headers: { location: `/tasks/${task.id}` } });
}

function taskNotFound(id: string) {
  return problem(404, `Task ${id} does not exist.`);
}
