import { and, eq, isNull } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { problem } from "../../http/problem";
import { projects } from "./projects.table";

type Executor = Pick<BunSQLDatabase, "select">;

// PostgreSQL returns UUIDs in lowercase, and the Inbox and tree checks compare IDs as strings.
export const projectId = z.uuidv7().transform((id) => id.toLowerCase());

export async function isProjectNotDeleted(db: Executor, id: string) {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, id), isNull(projects.deleted_at)));

  return project !== undefined;
}

export function projectNotFound(id: string) {
  return problem(404, `Project ${id} does not exist.`);
}
