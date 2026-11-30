import type { AgendaDependencies } from "./agenda";
import { logAgendaError } from "./google-calendar";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { withContractVersion } from "../../http/contract-version";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import { completeAuthorization, OAUTH_COOKIE_NAME } from "./connection";

export const CALLBACK_PATH = "/calendar/connection/callback";

export function callbackRoutes(db: BunSQLDatabase, deps: AgendaDependencies): Routes {
  return {
    [CALLBACK_PATH]: {
      GET: async (request) => {
        let response: Response;
        try {
          const query = new URL(request.url).searchParams;
          const cookies = new Bun.CookieMap(request.headers.get("cookie") ?? "");
          const result = await completeAuthorization(db, deps, {
            code: query.get("code") ?? undefined,
            state: query.get("state") ?? undefined,
            error: query.get("error") ?? undefined,
            browserBinding: cookies.get(OAUTH_COOKIE_NAME) ?? undefined,
          });
          response = new Response(null, {
            status: 303,
            headers: { location: `/agenda/settings?google=${result}` },
          });
        } catch (error) {
          logAgendaError(error, 500);
          response = problem(500, "An unexpected error occurred.");
        }
        response.headers.set("cache-control", "no-store");
        response.headers.set("referrer-policy", "no-referrer");
        return withContractVersion(response);
      },
    },
  };
}
