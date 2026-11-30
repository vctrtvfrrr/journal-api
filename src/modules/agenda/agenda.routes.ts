import * as z from "zod";
import type { AgendaDependencies } from "./agenda";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Authenticator } from "../../http/auth";
import { readBody } from "../../http/body";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import {
  connectionState,
  disconnect,
  OAUTH_MAX_AGE_SECONDS,
  OAUTH_COOKIE_NAME,
  startAuthorization,
} from "./connection";

import {
  createEvent,
  deleteEvent,
  eventChangesInput,
  eventCreationInput,
  updateEvent,
} from "./event-writes";

const editQuery = z.object({
  scope: z.enum(["occurrence", "series"]).optional(),
  occurrence_start: z.string().optional(),
  version: z.string().min(1).max(256),
});

function editTarget(eventId: string | undefined, url: string) {
  const id = z.uuidv7().safeParse(eventId);
  if (!id.success) return problem(400, "The Event ID must be a UUIDv7.");
  const parsed = editQuery.safeParse(Object.fromEntries(new URL(url).searchParams));
  if (!parsed.success) return problem(400, "Provide a valid scope and version.");
  const { scope, occurrence_start: occurrenceStart, version } = parsed.data;
  if (scope === "occurrence" && occurrenceStart === undefined)
    return problem(400, "The occurrence_start query parameter is required with scope=occurrence.");
  if (scope !== "occurrence" && occurrenceStart !== undefined)
    return problem(400, "The occurrence_start query parameter requires scope=occurrence.");
  return { id: id.data, scope, occurrenceStart, version };
}
import { getEventDetail, listCalendars, listOccurrences } from "./occurrences";
import { occurrenceWindow } from "./period";

export function agendaRoutes(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  auth: Authenticator,
): Routes {
  return {
    "/calendars": {
      GET: async () => Response.json(await listCalendars(db)),
    },
    "/calendar/occurrences": {
      GET: async (request) => {
        const window = occurrenceWindow(new URL(request.url).searchParams);
        if (!window)
          return problem(
            400,
            "Provide valid from, to, and time_zone query parameters for a range of 1 to 62 days.",
          );
        return Response.json(await listOccurrences(db, window));
      },
    },
    "/calendar/events": {
      POST: async (request) => {
        const input = await readBody(request, eventCreationInput);
        if (input instanceof Response) return input;
        const result = await createEvent(db, deps, input);
        if ("detail" in result) return problem(result.status, result.detail);
        return Response.json(result.event, {
          status: result.status,
          headers:
            result.status === 201
              ? { location: `/calendar/events/${result.event.event_id}` }
              : undefined,
        });
      },
    },
    "/calendar/events/:id": {
      DELETE: async (request) => {
        const target = editTarget(request.params.id, request.url);
        if (target instanceof Response) return target;
        const failure = await deleteEvent(db, deps, target);
        return failure
          ? problem(failure.status, failure.detail)
          : new Response(null, { status: 204 });
      },
      PATCH: async (request) => {
        const changes = await readBody(request, eventChangesInput);
        if (changes instanceof Response) return changes;
        const target = editTarget(request.params.id, request.url);
        if (target instanceof Response) return target;
        if (target.scope === "series" && changes.period)
          return problem(400, "The period cannot be changed with scope=series.");
        const result = await updateEvent(db, deps, target, changes);
        return "status" in result ? problem(result.status, result.detail) : Response.json(result);
      },
      GET: async (request) => {
        const id = z.uuidv7().safeParse(request.params.id);
        if (!id.success) return problem(400, "The Event ID must be a UUIDv7.");
        const occurrenceStart = new URL(request.url).searchParams.get("occurrence_start");
        const result = await getEventDetail(db, id.data, occurrenceStart ?? undefined);
        if (result === "bad_request")
          return problem(400, "The occurrence_start query parameter is invalid for this Event.");
        if (result === "not_found") return problem(404, "The Event or Occurrence was not found.");
        return Response.json(result);
      },
    },
    "/calendar/sync": {
      POST: async () => {
        const connection = await connectionState(db, deps);
        if (connection.status !== "connected") {
          return problem(409, "The Google Connection is not connected.");
        }
        const result = deps.sync.request();
        return Response.json(await connectionState(db, deps), {
          status: result === "throttled" ? 200 : 202,
        });
      },
    },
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
