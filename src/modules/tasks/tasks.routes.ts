import { and, asc, desc, eq, getColumns, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { createInsertSchema, createUpdateSchema } from "drizzle-orm/zod";
import { z } from "zod";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import { json, type JsonBody, type Schema } from "../../http/json";
import {
  deleteSubtree,
  lockTree,
  moveSubtreeToProject,
  parentRejection,
  projectOfTask,
  projectRejection,
} from "./task-tree";
import { tasks } from "./tasks.table";
import { formatPartialDate, parsePartialDate, type StoredDate } from "../../lib/partial-date";
import { trimWhitespace } from "../../lib/text";
import { isProjectNotDeleted, projectId, projectNotFound } from "../projects/projects.routes";
import { parseTaskFilters, taskFilterCondition } from "./task-filters";
import { INBOX_ID } from "../projects/projects.table";

const { deleted_at: _, ...taskFields } = getColumns(tasks);

type StoredTask = Omit<typeof tasks.$inferSelect, "deleted_at">;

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

const taskDate = z
  .string()
  .transform((text, context) => {
    const stored = parsePartialDate(text);
    if (stored) return stored;
    context.issues.push({
      code: "custom",
      input: text,
      message: "Must be a Partial Date that exists, such as 2026-12-05.",
    });
    return z.NEVER;
  })
  .nullable();

const newTaskSchema = createInsertSchema(tasks, fieldRules)
  .pick(writableFields)
  .extend({
    parent_id: parentId.default(null),
    project_id: projectId.optional(),
    date: taskDate.default(null),
  })
  .strict();
const taskChangesSchema = createUpdateSchema(tasks, fieldRules)
  .pick(writableFields)
  .extend({
    parent_id: parentId.optional(),
    project_id: projectId.optional(),
    date: taskDate.optional(),
  })
  .strict();

export function taskRoutes(db: BunSQLDatabase) {
  async function currentTask(tx: BunSQLDatabase, id: string) {
    const [task] = await tx
      .select({
        parent_id: tasks.parent_id,
        deleted: sql<boolean>`${tasks.deleted_at} is not null`,
      })
      .from(tasks)
      .where(eq(tasks.id, id));
    return task;
  }

  async function findTask(id: string) {
    const [task] = await db
      .select(taskFields)
      .from(tasks)
      .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)));

    return task ? json<Schema<"Task">>(toApiTask(task)) : taskNotFound(id);
  }

  return {
    "/tasks": {
      async GET(request: Request) {
        const filters = parseTaskFilters(new URL(request.url).searchParams);
        if (filters instanceof Response) return filters;
        if (filters.projectId && !(await isProjectNotDeleted(db, filters.projectId))) {
          return projectNotFound(filters.projectId);
        }

        const rows = await db
          .select(taskFields)
          .from(tasks)
          .where(and(isNull(tasks.deleted_at), taskFilterCondition(filters)))
          .orderBy(asc(tasks.priority), desc(tasks.created_at), asc(tasks.id));

        return json<Schema<"Task">[]>(rows.map(toApiTask));
      },
      async POST(request: Request) {
        const input = await readBody(request, newTaskSchema);
        if (input instanceof Response) return input;
        const id = Bun.randomUUIDv7();

        const insert = (tx: BunSQLDatabase, project_id: string) =>
          tx
            .insert(tasks)
            .values({ ...input, ...dateColumns(input.date), id, project_id })
            .returning(taskFields)
            .then(([task]) => created(toApiTask(task!)));

        if (input.parent_id === null && input.project_id === undefined) {
          return insert(db, INBOX_ID);
        }
        return db.transaction(async (tx) => {
          await lockTree(tx);
          const rejection =
            (await parentRejection(tx, id, input.parent_id)) ??
            (await projectRejection(tx, input.project_id, input.parent_id));
          if (rejection) return rejection;
          return insert(tx, await projectAfterReplace(tx, input));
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
          if ((await currentTask(tx, id))?.deleted) return taskDeleted(id);
          const rejection =
            (await parentRejection(tx, id, input.parent_id)) ??
            (await projectRejection(tx, input.project_id, input.parent_id));
          if (rejection) return rejection;
          const project_id = await projectAfterReplace(tx, input);

          const [row] = await tx
            .insert(tasks)
            .values({ ...input, ...dateColumns(input.date), id, project_id })
            .onConflictDoUpdate({
              target: tasks.id,
              set: {
                project_id,
                parent_id: input.parent_id,
                title: input.title,
                description: input.description ?? null,
                status: input.status ?? sql`default`,
                priority: input.priority ?? sql`default`,
                ...dateColumns(input.date),
                updated_at: sql`statement_timestamp()`,
              },
              setWhere: isNull(tasks.deleted_at),
            })
            .returning({ ...taskFields, inserted: sql<boolean>`xmax = 0` });

          if (!row) return taskDeleted(id);
          const { inserted, ...task } = row;
          if (inserted) return created(toApiTask(task));
          await moveSubtreeToProject(tx, id, project_id);
          return json<Schema<"Task">>(toApiTask(task));
        });
      }),
      PATCH: withTaskId(async (id, request) => {
        const body = await readBody(request, taskChangesSchema);
        if (body instanceof Response) return body;
        const { date, ...changes } = body;
        if (Object.keys(changes).length === 0 && date === undefined) return findTask(id);
        const columns = { ...changes, ...(date === undefined ? {} : dateColumns(date)) };

        const update = async (tx: BunSQLDatabase, project_id?: string) => {
          const [task] = await tx
            .update(tasks)
            .set({ ...columns, project_id, updated_at: sql`statement_timestamp()` })
            .where(and(eq(tasks.id, id), isNull(tasks.deleted_at)))
            .returning(taskFields);

          return task ? json<Schema<"Task">>(toApiTask(task)) : taskNotFound(id);
        };

        if (changes.parent_id === undefined && changes.project_id === undefined) return update(db);
        return db.transaction(async (tx) => {
          await lockTree(tx);
          const current = await currentTask(tx, id);
          if (!current || current.deleted) return taskNotFound(id);
          const parent = changes.parent_id === undefined ? current.parent_id : changes.parent_id;
          const rejection =
            (changes.parent_id === undefined
              ? undefined
              : await parentRejection(tx, id, changes.parent_id)) ??
            (await projectRejection(tx, changes.project_id, parent));
          if (rejection) return rejection;

          const project_id =
            changes.project_id ??
            (changes.parent_id ? await projectOfTask(tx, changes.parent_id) : undefined);
          const response = await update(tx, project_id);
          if (project_id) await moveSubtreeToProject(tx, id, project_id);
          return response;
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

async function projectAfterReplace(
  tx: BunSQLDatabase,
  input: { parent_id: string | null; project_id?: string },
) {
  if (input.project_id) return input.project_id;
  if (input.parent_id === null) return INBOX_ID;
  return (await projectOfTask(tx, input.parent_id))!;
}

function dateColumns(date: StoredDate | null) {
  return date ?? { date: null, date_precision: null };
}

function toApiTask({ date, date_precision, ...task }: StoredTask): JsonBody<Schema<"Task">> {
  return {
    ...task,
    date: date && date_precision ? formatPartialDate({ date, date_precision }) : null,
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
