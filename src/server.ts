import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { authenticator } from "./http/auth";
import { checkContractVersion, withContractVersion } from "./http/contract-version";
import { problem } from "./http/problem";
import { originPolicy, type OriginPolicy } from "./http/origin";
import { allowedMethods, type Handler, mapHandlers } from "./http/routing";
import { deviceRoutes } from "./modules/devices/devices.routes";
import { notebookRoutes } from "./modules/notebooks/notebooks.routes";
import { noteRoutes } from "./modules/notes/notes.routes";
import { taskRoutes } from "./modules/tasks/tasks.routes";

export function serve(
  db: BunSQLDatabase,
  {
    passwordHash,
    trustedOrigins = [],
    ...options
  }: { passwordHash: string; trustedOrigins?: readonly string[]; hostname?: string; port?: number },
) {
  const origins = originPolicy(trustedOrigins);
  const auth = authenticator(db, origins);
  const routes = appRoutes(db, passwordHash, origins, auth);

  return Bun.serve({
    ...options,
    routes: mapHandlers(routes, versioned),
    fetch: versioned(
      auth.guard((request) => {
        const allowed = allowedMethods(routes, new URL(request.url).pathname);
        if (!allowed) return problem(404, "The requested resource does not exist.");

        const response = problem(405, `${request.method} is not allowed on this resource.`);
        response.headers.set("allow", allowed.join(", "));
        return response;
      }),
    ),
    error(error) {
      console.error(error);
      return withContractVersion(problem(500, "An unexpected error occurred."));
    },
  });
}

export function appRoutes(
  db: BunSQLDatabase,
  passwordHash: string,
  origins: OriginPolicy = originPolicy([]),
  auth = authenticator(db, origins),
) {
  return {
    ...auth.guardAll({ ...taskRoutes(db), ...notebookRoutes(db), ...noteRoutes(db) }),
    ...deviceRoutes(db, passwordHash, auth, origins),
  };
}

function versioned(handle: Handler): Handler {
  return async (request, server) =>
    withContractVersion(checkContractVersion(request) ?? (await handle(request, server)));
}
