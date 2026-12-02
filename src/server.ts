import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { authenticator } from "./http/auth";
import { checkContractVersion, withContractVersion } from "./http/contract-version";
import { problem } from "./http/problem";
import { originPolicy, type OriginPolicy } from "./http/origin";
import { allowedMethods, type Handler, mapHandlers } from "./http/routing";
import { agendaRoutes } from "./modules/agenda/agenda.routes";
import { CALLBACK_PATH, callbackRoutes } from "./modules/agenda/callback.routes";
import { agendaDependencies, type AgendaDependencies } from "./modules/agenda/agenda";
import { logAgendaError } from "./modules/agenda/google-calendar";
import { deviceRoutes } from "./modules/devices/devices.routes";
import { healthRoutes } from "./modules/health/health.routes";
import { notebookRoutes } from "./modules/notebooks/notebooks.routes";
import { noteRoutes } from "./modules/notes/notes.routes";
import { projectRoutes } from "./modules/projects/projects.routes";
import { rhythmDayRoutes } from "./modules/rhythms/rhythm-day.routes";
import { rhythmLifecycleRoutes } from "./modules/rhythms/rhythm-lifecycle.routes";
import { rhythmRecordingRoutes } from "./modules/rhythms/rhythm-recordings.routes";
import { rhythmReportRoutes } from "./modules/rhythms/rhythm-report.routes";
import { rhythmRoutes } from "./modules/rhythms/rhythms.routes";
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
    agenda = agendaDependencies(db, clock),
    ...options
  }: {
    passwordHash: string;
    trustedOrigins?: readonly string[];
    hostname?: string;
    port?: number;
    agenda?: AgendaDependencies;
  } & Partial<WeatherDependencies>,
) {
  const origins = originPolicy(trustedOrigins);
  const auth = authenticator(db, origins);
  const routes = appRoutes(db, passwordHash, origins, { clock, openMeteo }, auth, agenda);
  const callback = callbackRoutes(db, agenda);
  const allRoutes = { ...routes, ...callback };
  const fallback = withHttpPolicies(
    auth.guard((request) => {
      const allowed = allowedMethods(allRoutes, new URL(request.url).pathname);
      if (!allowed) return problem(404, "The requested resource does not exist.");

      const response = problem(405, `${request.method} is not allowed on this resource.`);
      response.headers.set("allow", allowed.join(", "));
      return response;
    }),
    origins,
    true,
  );

  return Bun.serve({
    ...options,
    routes: {
      ...healthRoutes(db),
      ...mapHandlers(
        callback,
        (handle) => (request, server) =>
          request.method === "GET" && new URL(request.url).pathname === CALLBACK_PATH
            ? handle(request, server)
            : fallback(request, server),
      ),
      ...routes,
    },
    fetch: fallback,
    error: (error) => withContractVersion(internalError(error, true)),
  });
}

export function appRoutes(
  db: BunSQLDatabase,
  passwordHash: string,
  origins: OriginPolicy,
  weather: WeatherDependencies = { clock: systemClock, openMeteo: openMeteoClient() },
  auth = authenticator(db, origins),
  agenda = agendaDependencies(db, weather.clock),
) {
  const routes = {
    ...auth.guardAll({
      ...projectRoutes(db),
      ...rhythmRoutes(db, weather.clock),
      ...rhythmDayRoutes(db, weather.clock),
      ...rhythmReportRoutes(db),
      ...rhythmLifecycleRoutes(db, weather.clock),
      ...rhythmRecordingRoutes(db, weather.clock),
      ...taskRoutes(db),
      ...notebookRoutes(db),
      ...noteRoutes(db),
      ...weatherRoutes(db, weather),
    }),
    ...deviceRoutes(db, passwordHash, auth, origins),
  };
  return {
    ...mapHandlers(routes, (handle) => withHttpPolicies(handle, origins)),
    ...mapHandlers(auth.guardAll(agendaRoutes(db, agenda, auth)), (handle) =>
      withHttpPolicies(handle, origins, true),
    ),
  };
}

function withHttpPolicies(handle: Handler, origins: OriginPolicy, sensitive = false): Handler {
  return async (request, server) => {
    const response =
      checkContractVersion(request) ??
      origins.preflight(request) ??
      (await handleSafely(handle, sensitive, request, server));
    return withContractVersion(origins.withCors(request, response));
  };
}

async function handleSafely(handle: Handler, sensitive: boolean, ...args: Parameters<Handler>) {
  try {
    return await handle(...args);
  } catch (error) {
    return internalError(error, sensitive);
  }
}

function internalError(error: unknown, sensitive = false) {
  if (sensitive) logAgendaError(error, 500);
  else console.error(error);
  return problem(500, "An unexpected error occurred.");
}
