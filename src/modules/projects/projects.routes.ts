import { and, asc, DrizzleQueryError, eq, isNull, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import { json, type JsonBody, type Schema } from "../../http/json";
import { trimWhitespace } from "../../lib/text";
import { lockTree } from "../tasks/task-tree";
import { INBOX_ID, INBOX_NAME, PROJECTS_NOT_DELETED_NAME, projects } from "./projects.table";

type Executor = Pick<BunSQLDatabase, "select">;

const projectFields = {
  id: projects.id,
  name: projects.name,
  created_at: projects.created_at,
  updated_at: projects.updated_at,
};

const projectSchema = z
  .object({ name: z.string().overwrite(trimWhitespace).min(1).max(30) })
  .strict();

const projectChangesSchema = projectSchema.partial();

// PostgreSQL returns UUIDs in lowercase, and the Inbox and tree checks compare IDs as strings.
export const projectId = z.uuidv7().transform((id) => id.toLowerCase());

export async function isProjectNotDeleted(db: Executor, id: string) {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, id), isNull(projects.deleted_at)));

  return project !== undefined;
}

export function projectRoutes(db: BunSQLDatabase) {
  async function findProject(id: string) {
    const [project] = await db
      .select(projectFields)
      .from(projects)
      .where(and(eq(projects.id, id), isNull(projects.deleted_at)));

    return project ? json<Schema<"Project">>(project) : projectNotFound(id);
  }

  return {
    "/projects": {
      async GET() {
        const rows = await db
          .select(projectFields)
          .from(projects)
          .where(isNull(projects.deleted_at))
          .orderBy(asc(projects.created_at), asc(projects.id));

        return json<Schema<"Project">[]>(rows);
      },
      async POST(request: Request) {
        const input = await readBody(request, projectSchema);
        if (input instanceof Response) return input;

        return withUniqueName(input.name, async () => {
          const [project] = await db
            .insert(projects)
            .values({ ...input, id: Bun.randomUUIDv7() })
            .returning(projectFields);

          return created(project!);
        });
      },
    },
    "/projects/:id": {
      GET: withProjectId(findProject),
      PUT: withProjectId(async (id, request) => {
        const input = await readBody(request, projectSchema);
        if (input instanceof Response) return input;
        if (renamesInbox(id, input.name)) return inboxRenamed();

        return withUniqueName(input.name, async () => {
          const [row] = await db
            .insert(projects)
            .values({ ...input, id })
            .onConflictDoUpdate({
              target: projects.id,
              set: { name: input.name, updated_at: sql`now()` },
              setWhere: isNull(projects.deleted_at),
            })
            .returning({ ...projectFields, inserted: sql<boolean>`xmax = 0` });

          if (!row) return problem(409, `Project ${id} was deleted.`);
          const { inserted, ...project } = row;
          return inserted ? created(project) : json<Schema<"Project">>(project);
        });
      }),
      PATCH: withProjectId(async (id, request) => {
        const changes = await readBody(request, projectChangesSchema);
        if (changes instanceof Response) return changes;
        if (changes.name === undefined) return findProject(id);
        if (renamesInbox(id, changes.name)) return inboxRenamed();

        return withUniqueName(changes.name, async () => {
          const [project] = await db
            .update(projects)
            .set({ ...changes, updated_at: sql`now()` })
            .where(and(eq(projects.id, id), isNull(projects.deleted_at)))
            .returning(projectFields);

          return project ? json<Schema<"Project">>(project) : projectNotFound(id);
        });
      }),
      DELETE: withProjectId(async (id) => {
        if (id === INBOX_ID) return problem(409, "The Inbox cannot be deleted.");

        return db.transaction(async (tx) => {
          await lockTree(tx);
          const [project] = await tx
            .update(projects)
            .set({ deleted_at: sql`now()` })
            .where(and(eq(projects.id, id), isNull(projects.deleted_at)))
            .returning({ id: projects.id });

          if (!project) return projectNotFound(id);
          return new Response(null, { status: 204 });
        });
      }),
    },
  };
}

function renamesInbox(id: string, name: string) {
  return id === INBOX_ID && name !== INBOX_NAME;
}

function inboxRenamed() {
  return problem(409, "The Inbox cannot be renamed.");
}

async function withUniqueName(name: string, write: () => Promise<Response>) {
  try {
    return await write();
  } catch (error) {
    if (!violatesUniqueProjectName(error)) throw error;
    return problem(409, `A project named ${name} already exists.`);
  }
}

function violatesUniqueProjectName(error: unknown) {
  if (!(error instanceof DrizzleQueryError)) return false;
  const cause = error.cause as { constraint?: unknown } | undefined;
  return cause?.constraint === PROJECTS_NOT_DELETED_NAME;
}

type ProjectRequest = Bun.BunRequest<"/projects/:id">;

function withProjectId(handle: (id: string, request: ProjectRequest) => Promise<Response>) {
  return (request: ProjectRequest) => {
    const id = projectId.safeParse(request.params.id);
    if (!id.success) return problem(400, "Project ID must be a UUIDv7.");
    return handle(id.data, request);
  };
}

function created(project: JsonBody<Schema<"Project">>) {
  return json<Schema<"Project">>(project, {
    status: 201,
    headers: { location: `/projects/${project.id}` },
  });
}

export function projectNotFound(id: string) {
  return problem(404, `Project ${id} does not exist.`);
}
