import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { authenticator } from "./http/auth";
import { checkContractVersion, withContractVersion } from "./http/contract-version";
import { problem } from "./http/problem";
import { originPolicy, type OriginPolicy } from "./http/origin";
import { allowedMethods, type Handler, mapHandlers } from "./http/routing";
import { deviceRoutes } from "./modules/devices/devices.routes";
import { healthRoutes } from "./modules/health/health.routes";
import { notebookRoutes } from "./modules/notebooks/notebooks.routes";
import { noteRoutes } from "./modules/notes/notes.routes";
import { projectRoutes } from "./modules/projects/projects.routes";
import { taskRoutes } from "./modules/tasks/tasks.routes";
import { openMeteoClient } from "./modules/weather/open-meteo";
import { type WeatherDependencies, weatherRoutes } from "./modules/weather/weather";
import { systemClock } from "./lib/clock";

export function serve(
  db: BunSQLDatabase,
  {
    passwordHash,
    trustedOrigins = [],
    clock = systemClock,
    openMeteo = openMeteoClient(),
    ...options
  }: {
    passwordHash: string;
    trustedOrigins?: readonly string[];
    hostname?: string;
    port?: number;
  } & Partial<WeatherDependencies>,
) {
  const origins = originPolicy(trustedOrigins);
  const auth = authenticator(db, origins);
  const routes = appRoutes(db, passwordHash, origins, { clock, openMeteo }, auth);

  return Bun.serve({
    ...options,
    routes: {
      ...healthRoutes(db),
      ...mapHandlers(routes, (handle) => withHttpPolicies(handle, origins)),
    },
    fetch: withHttpPolicies(
      auth.guard((request) => {
        const allowed = allowedMethods(routes, new URL(request.url).pathname);
        if (!allowed) return problem(404, "The requested resource does not exist.");

        const response = problem(405, `${request.method} is not allowed on this resource.`);
        response.headers.set("allow", allowed.join(", "));
        return response;
      }),
      origins,
    ),
    error: (error) => withContractVersion(internalError(error)),
  });
}

export function appRoutes(
  db: BunSQLDatabase,
  passwordHash: string,
  origins: OriginPolicy,
  weather: WeatherDependencies = { clock: systemClock, openMeteo: openMeteoClient() },
  auth = authenticator(db, origins),
) {
  return {
    ...auth.guardAll({
      ...projectRoutes(db),
      ...taskRoutes(db),
      ...notebookRoutes(db),
      ...noteRoutes(db),
      ...weatherRoutes(db, weather),
    }),
    ...deviceRoutes(db, passwordHash, auth, origins),
  };
}

function withHttpPolicies(handle: Handler, origins: OriginPolicy): Handler {
  return async (request, server) => {
    const response =
      checkContractVersion(request) ??
      origins.preflight(request) ??
      (await handleSafely(handle, request, server));
    return withContractVersion(origins.withCors(request, response));
  };
}

async function handleSafely(...[handle, request, server]: [Handler, ...Parameters<Handler>]) {
  try {
    return await handle(request, server);
  } catch (error) {
    return internalError(error);
  }
}

function internalError(error: unknown) {
  console.error(error);
  return problem(500, "An unexpected error occurred.");
}
