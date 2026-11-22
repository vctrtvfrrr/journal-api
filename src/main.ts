import { asc, desc, isNull } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { connectDatabase } from "./db";
import { runMigrations } from "./migrate";
import { tasks } from "./schema";

export function serve(db: BunSQLDatabase, options?: { hostname?: string; port?: number }) {
  return Bun.serve({
    ...options,
    routes: {
      "/tasks": {
        async GET() {
          const rows = await db
            .select()
            .from(tasks)
            .where(isNull(tasks.deleted_at))
            .orderBy(asc(tasks.priority), desc(tasks.created_at), asc(tasks.id));

          return Response.json(rows);
        },
      },
    },
  });
}

if (import.meta.main) {
  const db = connectDatabase();
  await runMigrations(db);
  serve(db);
}
