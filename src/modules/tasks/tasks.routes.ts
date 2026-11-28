import { and, asc, desc, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { createInsertSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import { json, type JsonBody, type Schema } from "../../http/json";
import { deleteSubtree, lockTree, parentRejection } from "./task-tree";
import { tasks } from "./tasks.table";
import { trimWhitespace } from "../../lib/text";

const { deleted_at: _, ...taskFields } = getColumns(tasks);

const writableFields = { title: true, description: true, status: true, priority: true } as const;

const fieldRules = {
  title: (schema: z.ZodString) => schema.overwrite(trimWhitespace).min(1).max(200),
  description: (schema: z.ZodString) =>
    schema
      .overwrite(trimWhitespace)
      .max(10_000)
      .transform((description) => description || null),
  priority: (schema: z.ZodInt) => schema.min(1).max(5),
};

// PostgreSQL returns UUIDs in lowercase, and the tree checks compare IDs as strings.
const taskId = z.uuidv7().transform((id) => id.toLowerCase());
const parentId = taskId.nullable();

const newTaskSchema = createInsertSchema(tasks, fieldRules)
  .pick(writableFields)
  .extend({ parent_id: parentId.default(null) })
  .strict();
const taskChangesSchema = createUpdateSchema(tasks, fieldRules)
  .pick(writableFields)
  .extend({ parent_id: parentId.optional() })
  .strict();

export function taskRoutes(db: BunSQLDatabase) {
  async function taskStatus(tx: BunSQLDatabase, id: string) {
    const [task] = await tx
      .select({ deleted: sql<boolean>`${tasks.deleted_at} is not null` })
      .from(tasks)
      .where(eq(tasks.id, id));

    if (!task) return "missing";
    return task.deleted ? "deleted" : "not-deleted";
  }

  async function findTask(id: string) {
    const [task] = await db
      .select(taskFields)
      .from(tasks)
      .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)));

    return task ? json<Schema<"Task">>(task) : taskNotFound(id);
  }

  return {
    "/tasks": {
      async GET() {
        const rows = await db
          .select(taskFields)
          .from(tasks)
          .where(isNull(tasks.deleted_at))
          .orderBy(asc(tasks.priority), desc(tasks.created_at), asc(tasks.id));

        return json<Schema<"Task">[]>(rows);
      },
      async POST(request: Request) {
        const input = await readBody(request, newTaskSchema);
        if (input instanceof Response) return input;
        const id = Bun.randomUUIDv7();

        const insert = (tx: BunSQLDatabase) =>
          tx
            .insert(tasks)
            .values({ ...input, id })
            .returning(taskFields)
            .then(([task]) => created(task!));

        if (input.parent_id === null) return insert(db);
        return db.transaction(async (tx) => {
          await lockTree(tx);
          return (await parentRejection(tx, id, input.parent_id)) ?? insert(tx);
        });
      },
    },
    "/tasks/:id": {
      GET: withTaskId(findTask),
      PUT: withTaskId(async (id, request) => {
        const input = await readBody(request, newTaskSchema);
        if (input instanceof Response) return input;

        return db.transaction(async (tx) => {
          await lockTree(tx);
          if ((await taskStatus(tx, id)) === "deleted") return taskDeleted(id);
          const rejection = await parentRejection(tx, id, input.parent_id);
          if (rejection) return rejection;

          const [row] = await tx
            .insert(tasks)
            .values({ ...input, id })
            .onConflictDoUpdate({
              target: tasks.id,
              set: {
                parent_id: input.parent_id,
                title: input.title,
                description: input.description ?? null,
                status: input.status ?? sql`default`,
                priority: input.priority ?? sql`default`,
                updated_at: sql`statement_timestamp()`,
              },
              setWhere: isNull(tasks.deleted_at),
            })
            .returning({ ...taskFields, inserted: sql<boolean>`xmax = 0` });

          if (!row) return taskDeleted(id);
          const { inserted, ...task } = row;
          return inserted ? created(task) : json<Schema<"Task">>(task);
        });
      }),
      PATCH: withTaskId(async (id, request) => {
        const changes = await readBody(request, taskChangesSchema);
        if (changes instanceof Response) return changes;
        if (Object.keys(changes).length === 0) return findTask(id);

        const update = async (tx: BunSQLDatabase) => {
          const [task] = await tx
            .update(tasks)
            .set({ ...changes, updated_at: sql`statement_timestamp()` })
            .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)))
            .returning(taskFields);

          return task ? json<Schema<"Task">>(task) : taskNotFound(id);
        };

        const parent = changes.parent_id;
        if (parent === undefined) return update(db);
        return db.transaction(async (tx) => {
          await lockTree(tx);
          if ((await taskStatus(tx, id)) !== "not-deleted") return taskNotFound(id);
          return (await parentRejection(tx, id, parent)) ?? update(tx);
        });
      }),
      DELETE: withTaskId(async (id) => {
        return db.transaction(async (tx) => {
          await lockTree(tx);
          if ((await deleteSubtree(tx, id)) === 0) return taskNotFound(id);
          return new Response(null, { status: 204 });
        });
      }),
    },
  };
}

type TaskRequest = Bun.BunRequest<"/tasks/:id">;

function withTaskId(handle: (id: string, request: TaskRequest) => Promise<Response>) {
  return (request: TaskRequest) => {
    const id = taskId.safeParse(request.params.id);
    if (!id.success) return problem(400, "Task ID must be a UUIDv7.");
    return handle(id.data, request);
  };
}

function created(task: JsonBody<Schema<"Task">>) {
  return json<Schema<"Task">>(task, { status: 201, headers: { location: `/tasks/${task.id}` } });
}

function taskNotFound(id: string) {
  return problem(404, `Task ${id} does not exist.`);
}

function taskDeleted(id: string) {
  return problem(409, `Task ${id} was deleted.`);
}
