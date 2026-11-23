import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { connectDatabase } from "./db";
import { runMigrations } from "./migrate";
import { notebookRoutes } from "./notebooks";
import { noteRoutes } from "./notes";
import { problem } from "./problem";
import { taskRoutes } from "./tasks";

export function serve(db: BunSQLDatabase, options?: { hostname?: string; port?: number }) {
  const routes = { ...taskRoutes(db), ...notebookRoutes(db), ...noteRoutes(db) };

  return Bun.serve({
    ...options,
    routes,
    fetch(request) {
      const allowed = allowedMethods(routes, new URL(request.url).pathname);
      if (!allowed) return problem(404, "The requested resource does not exist.");

      const response = problem(405, `${request.method} is not allowed on this resource.`);
      response.headers.set("allow", allowed.join(", "));
      return response;
    },
    error(error) {
      console.error(error);
      return problem(500, "An unexpected error occurred.");
    },
  });
}

function allowedMethods(routes: Record<string, object>, pathname: string) {
  for (const [path, handlers] of Object.entries(routes)) {
    const pattern = new RegExp(`^${path.replaceAll(/:[^/]+/g, "[^/]+")}$`);
    if (pattern.test(pathname)) return Object.keys(handlers);
  }
}

if (import.meta.main) {
  const db = connectDatabase();
  await runMigrations(db);
  serve(db);
}
