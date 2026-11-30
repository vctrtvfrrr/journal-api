import type { GoogleCalendarConfig } from "../src/config";
import { systemClock, type Clock } from "../src/lib/clock";
import {
  GOOGLE_SCOPES,
  type GoogleCalendarListEntry,
  type GoogleEvent,
  type GoogleIdentity,
} from "../src/modules/agenda/google-calendar";

export const TEST_GOOGLE_CONFIG: GoogleCalendarConfig = {
  clientId: "google-test-client",
  clientSecret: "google-test-secret",
  redirectUri: "https://app.journal.test/api/calendar/connection/callback",
  tokenKey: new Uint8Array(32).fill(42),
};
export const TEST_GOOGLE_REFRESH_TOKEN = "google-test-refresh-token";
const DEFAULT_IDENTITY = { sub: "sub-owner", email: "owner@example.com" };
const PAGE_SIZE = 2;

type Failure = {
  matcher: (request: Request) => boolean;
  response: Response | Promise<Response> | "network";
};

type EventChanges = {
  events: Map<string, GoogleEvent>;
  changes: (GoogleEvent | undefined)[];
  minimumCursor: number;
};

function page<T>(items: T[], query: URLSearchParams) {
  const offset = Number(query.get("pageToken") ?? 0);
  const end = offset + PAGE_SIZE;
  return {
    items: items.slice(offset, end),
    nextPageToken: end < items.length ? String(end) : undefined,
  };
}

function error(status: number, reason: string) {
  return Response.json({ error: { errors: [{ reason }] } }, { status });
}

function sameStart(event: GoogleEvent, original: string) {
  const time = event.originalStartTime;
  return (
    time?.date === original ||
    (time?.dateTime !== undefined && Date.parse(time.dateTime) === Date.parse(original))
  );
}

function applyPatch(event: GoogleEvent, patch: Record<string, unknown>): GoogleEvent {
  const saved = structuredClone(event);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) Reflect.deleteProperty(saved, key);
    else if ((key === "start" || key === "end") && value && typeof value === "object") {
      const time = { ...saved[key] };
      for (const [field, item] of Object.entries(value)) {
        if (item === null) Reflect.deleteProperty(time, field);
        else Reflect.set(time, field, item);
      }
      saved[key] = time;
    } else Reflect.set(saved, key, value);
  }
  return saved;
}

export function fakeGoogle(clock: Clock = systemClock) {
  const requests: Request[] = [];
  const failures: Failure[] = [];
  const calendars = new Map<string, GoogleCalendarListEntry>();
  const calendarsEvents = new Map<string, EventChanges>();
  const instances = new Map<string, Map<string, GoogleEvent[]>>();
  let identity = DEFAULT_IDENTITY;
  let scopes: readonly string[] = GOOGLE_SCOPES;
  let revoked = false;
  let loseInsertResponse = false;
  let tokenCounter = 0;
  let updatedAt = 0;

  function removeCalendar(calendarId: string) {
    calendars.delete(calendarId);
  }

  function eventsFor(calendarId: string) {
    let state = calendarsEvents.get(calendarId);
    if (!state) {
      state = { events: new Map(), changes: [], minimumCursor: 0 };
      calendarsEvents.set(calendarId, state);
    }
    return state;
  }

  function putEvent(calendarId: string, event: GoogleEvent) {
    const { events, changes } = eventsFor(calendarId);
    updatedAt = Math.max(updatedAt + 1, clock.now().getTime());
    const saved = { ...event, updated: new Date(updatedAt).toISOString(), etag: `"${updatedAt}"` };
    events.set(saved.id, saved);
    changes.push(saved);
    return saved;
  }

  function removeEvent(calendarId: string, eventId: string) {
    const old = eventsFor(calendarId).events.get(eventId);
    return putEvent(calendarId, {
      id: eventId,
      status: "cancelled",
      recurringEventId: old?.recurringEventId,
      originalStartTime: old?.originalStartTime,
    });
  }

  async function login(request: Request) {
    const params = new URLSearchParams(await request.text());
    const access = { access_token: `google-test-access-${++tokenCounter}`, expires_in: 3600 };
    if (params.get("grant_type") === "refresh_token") {
      return revoked
        ? Response.json({ error: "invalid_grant" }, { status: 400 })
        : Response.json(access);
    }

    const claims = Buffer.from(
      JSON.stringify({
        iss: "https://accounts.google.com",
        aud: params.get("client_id"),
        exp: clock.now().getTime() / 1000 + 3600,
        ...identity,
      }),
    ).toString("base64url");
    return Response.json({
      ...access,
      refresh_token: TEST_GOOGLE_REFRESH_TOKEN,
      scope: scopes.join(" "),
      id_token: `eyJhbGciOiJSUzI1NiJ9.${claims}.signature`,
    });
  }

  function listEvents(calendarId: string, query: URLSearchParams) {
    const { events, changes, minimumCursor } = eventsFor(calendarId);
    const syncToken = query.get("syncToken");
    const cursor = Number(syncToken);
    if (
      syncToken !== null &&
      (cursor < minimumCursor || cursor > changes.length || !Number.isInteger(cursor))
    ) {
      return error(410, "fullSyncRequired");
    }

    const changed = new Map(
      changes
        .slice(cursor)
        .filter((item) => item !== undefined)
        .map((item) => [item.id, item]),
    );
    const response = page(Array.from((syncToken === null ? events : changed).values()), query);
    return Response.json({
      ...response,
      nextSyncToken: response.nextPageToken ? undefined : String(changes.length),
    });
  }

  return {
    requests,
    account(next: GoogleIdentity, grantedScopes: readonly string[] = GOOGLE_SCOPES) {
      identity = next;
      scopes = grantedScopes;
      revoked = false;
    },
    addCalendar(entry: GoogleCalendarListEntry) {
      calendars.set(entry.id, entry);
    },
    updateCalendar(calendarId: string, patch: Partial<Omit<GoogleCalendarListEntry, "id">>) {
      const previous = calendars.get(calendarId);
      if (!previous) throw new Error("Unknown fake Calendar.");
      calendars.set(calendarId, { ...previous, ...patch });
    },
    removeCalendar,
    putEvent,
    removeEvent,
    setInstances(calendarId: string, masterId: string, events: GoogleEvent[]) {
      let byMaster = instances.get(calendarId);
      if (!byMaster) {
        byMaster = new Map();
        instances.set(calendarId, byMaster);
      }
      byMaster.set(masterId, events);
    },
    expireSyncTokens(calendarId: string) {
      const { changes } = eventsFor(calendarId);
      // Advance the sequence without mutating the current resource snapshot.
      changes.push(undefined);
      eventsFor(calendarId).minimumCursor = changes.length;
    },
    failNext(matcher: Failure["matcher"], response: Failure["response"]) {
      failures.push({ matcher, response });
    },
    loseNextInsertResponse() {
      loseInsertResponse = true;
    },
    revokeGrant() {
      revoked = true;
    },
    async fetch(request: Request): Promise<Response> {
      requests.push(request.clone() as Request);
      const failed = failures.findIndex(({ matcher }) => matcher(request));
      if (failed >= 0) {
        const [failure] = failures.splice(failed, 1);
        if (failure!.response === "network") throw new Error("Simulated network failure.");
        return failure!.response;
      }

      const url = new URL(request.url);
      if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token")
        return login(request);
      if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/revoke") {
        revoked = true;
        return new Response(null, { status: 200 });
      }
      if (url.pathname === "/calendar/v3/users/me/calendarList") {
        const items = Array.from(calendars.values()).filter(
          ({ hidden, deleted }) =>
            !deleted && (!hidden || url.searchParams.get("showHidden") === "true"),
        );
        return Response.json(page(items, url.searchParams));
      }

      const match = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+)(\/instances)?)?$/.exec(
        url.pathname,
      );
      if (!match) return error(404, "notFound");
      const calendarId = decodeURIComponent(match[1]!);
      const eventId = match[2] ? decodeURIComponent(match[2]) : undefined;
      const calendarEvents = eventsFor(calendarId).events;
      const calendarInstances = instances.get(calendarId);
      if (eventId && match[3]) {
        const start = url.searchParams.get("originalStart");
        const items = calendarInstances?.get(eventId) ?? [];
        return Response.json(
          page(
            start === null ? items : items.filter((event) => sameStart(event, start)),
            url.searchParams,
          ),
        );
      }

      if (!eventId && request.method === "GET") return listEvents(calendarId, url.searchParams);
      if (!eventId && request.method === "POST") {
        const body = (await request.json()) as Partial<GoogleEvent>;
        const id = body.id ?? Bun.randomUUIDv7();
        if (calendarEvents.has(id)) return error(409, "duplicate");
        const saved = putEvent(calendarId, {
          eventType: "default",
          organizer: { email: identity.email, self: true },
          ...body,
          id,
          status: body.status ?? "confirmed",
        });
        if (loseInsertResponse) {
          loseInsertResponse = false;
          throw new Error("Simulated response loss after the insert.");
        }
        return Response.json(saved);
      }

      const original = eventId
        ? (calendarEvents.get(eventId) ??
          [...(calendarInstances?.values() ?? [])].flat().find((item) => item.id === eventId))
        : undefined;
      if (!original || original.status === "cancelled") return error(404, "notFound");
      if (request.method === "GET") return Response.json(original);
      if (request.headers.get("if-match") !== original.etag) return error(412, "conditionNotMet");
      if (request.method === "DELETE") {
        putEvent(calendarId, {
          id: original.id,
          status: "cancelled",
          recurringEventId: original.recurringEventId,
          originalStartTime: original.originalStartTime,
        });
        return new Response(null, { status: 204 });
      }
      if (request.method === "PATCH") {
        const patch = (await request.json()) as Record<string, unknown>;
        return Response.json(putEvent(calendarId, applyPatch(original, patch)));
      }
      return error(405, "methodNotAllowed");
    },
  };
}

export type FakeGoogle = ReturnType<typeof fakeGoogle>;
