import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Authenticator } from "../../http/auth";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import {
  type AgendaDependencies,
  connectionState,
  disconnect,
  OAUTH_MAX_AGE_SECONDS,
  OAUTH_COOKIE_NAME,
  startAuthorization,
} from "./connection";

export function agendaRoutes(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  auth: Authenticator,
): Routes {
  return {
    "/calendar/connection": {
      GET: async () => Response.json(await connectionState(db, deps)),
      DELETE: async () => {
        await disconnect(db, deps);
        return new Response(null, { status: 204 });
      },
    },
    "/calendar/connection/authorization": {
      POST: async (request) => {
        const result = await startAuthorization(db, deps, auth.currentDeviceId(request)!);
        if (result === "not_configured") return problem(409, "Google Calendar is not configured.");
        return Response.json(
          { authorization_url: result.authorizationUrl },
          {
            headers: {
              "cache-control": "no-store",
              "set-cookie": `${OAUTH_COOKIE_NAME}=${result.browserBinding}; Path=/; Max-Age=${OAUTH_MAX_AGE_SECONDS}; HttpOnly; Secure; SameSite=Lax`,
            },
          },
        );
      },
    },
  };
}
