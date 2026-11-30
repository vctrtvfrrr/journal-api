import * as z from "zod";
import type { GoogleCalendarConfig } from "../../config";
import type { Clock } from "../../lib/clock";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events",
] as const;

const AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOCATION_URL = "https://oauth2.googleapis.com/revoke";
const CALENDAR_API = "https://www.googleapis.com/calendar/v3";
const GOOGLE_TIMEOUT_MS = 10_000;
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"]);

type Fetch = (request: Request) => Promise<Response>;
type RejectionStatus = 403 | 404 | 409 | 410 | 412;

export class GoogleUnavailable extends Error {}
export class GoogleGrantRevoked extends Error {}
export class GoogleSyncTokenExpired extends Error {}
export class GoogleRejected extends Error {
  constructor(readonly status: RejectionStatus) {
    super("Google rejected the Calendar request.");
  }
}

const googleCalendarListEntry = z.object({
  id: z.string().min(1),
  summary: z.string().optional(),
  summaryOverride: z.string().optional(),
  backgroundColor: z.string().optional(),
  timeZone: z.string().optional(),
  accessRole: z.string().optional(),
  selected: z.boolean().optional(),
  hidden: z.boolean().optional(),
  primary: z.boolean().optional(),
  deleted: z.boolean().optional(),
});

const googleEventTime = z.object({
  date: z.string().optional(),
  dateTime: z.string().optional(),
  timeZone: z.string().optional(),
});

const googleEvent = z.object({
  id: z.string().min(1),
  status: z.string().optional(),
  summary: z.string().optional(),
  description: z.string().optional(),
  location: z.string().optional(),
  start: googleEventTime.optional(),
  end: googleEventTime.optional(),
  originalStartTime: googleEventTime.optional(),
  recurringEventId: z.string().optional(),
  recurrence: z.array(z.string()).optional(),
  htmlLink: z.string().optional(),
  etag: z.string().optional(),
  updated: z.string().optional(),
  eventType: z.string().optional(),
  visibility: z.string().optional(),
  organizer: z.object({ self: z.boolean().optional(), email: z.string().optional() }).optional(),
  attendees: z
    .array(
      z.object({
        self: z.boolean().optional(),
        responseStatus: z.string().optional(),
      }),
    )
    .optional(),
  attendeesOmitted: z.boolean().optional(),
});

function page<Item extends z.ZodType>(item: Item) {
  return z.object({
    items: z.array(item).default([]),
    nextPageToken: z.string().optional(),
    nextSyncToken: z.string().optional(),
  });
}

const calendarListPage = page(googleCalendarListEntry);
const eventPage = page(googleEvent);

const accessTokenResponse = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
});
const codeExchangeResponse = accessTokenResponse.extend({
  refresh_token: z.string().min(1).optional(),
  scope: z.string(),
  id_token: z.string(),
});
const identityClaims = z.object({
  iss: z.enum(["accounts.google.com", "https://accounts.google.com"]),
  aud: z.string(),
  exp: z.number(),
  sub: z.string().min(1),
  email: z.email(),
});
const calendarError = z.object({
  error: z.object({
    errors: z.array(z.object({ reason: z.string() })).optional(),
  }),
});
const oauthError = z.object({ error: z.string() });

export type GoogleCalendarListEntry = z.infer<typeof googleCalendarListEntry>;
export type GoogleEvent = z.infer<typeof googleEvent>;
export type GoogleIdentity = { sub: string; email: string };

type GoogleAccessToken = { accessToken: string; expiresAt: Date };
export type GoogleTokens = GoogleAccessToken & {
  refreshToken?: string;
  scopes: string[];
  identity: GoogleIdentity;
};

type EventTimePatch = { date?: string | null; dateTime?: string | null; timeZone?: string | null };
type EventBody = Partial<
  Omit<GoogleEvent, "etag" | "description" | "location" | "start" | "end">
> & {
  description?: string | null;
  location?: string | null;
  start?: EventTimePatch;
  end?: EventTimePatch;
};
type EventListOptions = { syncToken?: string; pageToken?: string };

export interface GoogleCalendarClient {
  authorizationUrl(input: { state: string; codeChallenge: string }): string;
  exchangeCode(input: { code: string; codeVerifier: string }): Promise<GoogleTokens>;
  refreshAccessToken(refreshToken: string): Promise<GoogleAccessToken>;
  revoke(token: string, timeoutMs?: number): Promise<void>;
  listCalendarList(
    accessToken: string,
    pageToken?: string,
  ): Promise<z.infer<typeof calendarListPage>>;
  listEvents(
    accessToken: string,
    calendarGoogleId: string,
    options?: EventListOptions,
  ): Promise<z.infer<typeof eventPage>>;
  getEvent(
    accessToken: string,
    calendarGoogleId: string,
    eventGoogleId: string,
  ): Promise<GoogleEvent>;
  findInstance(
    accessToken: string,
    calendarGoogleId: string,
    masterGoogleId: string,
    originalStart: string,
  ): Promise<GoogleEvent | undefined>;
  insertEvent(accessToken: string, calendarGoogleId: string, body: EventBody): Promise<GoogleEvent>;
  patchEvent(
    accessToken: string,
    calendarGoogleId: string,
    eventGoogleId: string,
    body: EventBody,
    etag: string,
  ): Promise<GoogleEvent>;
  deleteEvent(
    accessToken: string,
    calendarGoogleId: string,
    eventGoogleId: string,
    etag: string,
  ): Promise<void>;
}

function endpoint(base: string, params: Record<string, string | undefined>) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url;
}

function eventsUrl(calendarId: string, eventId?: string) {
  const events = `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`;
  return eventId === undefined ? events : `${events}/${encodeURIComponent(eventId)}`;
}

function isRejection(status: number): status is RejectionStatus {
  return status === 403 || status === 404 || status === 409 || status === 410 || status === 412;
}

async function send(
  fetchFn: Fetch,
  url: string | URL,
  init: RequestInit,
  timeoutMs = GOOGLE_TIMEOUT_MS,
) {
  try {
    return await fetchFn(
      new Request(url.toString(), {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      }),
    );
  } catch {
    throw new GoogleUnavailable("Could not reach Google.");
  }
}

async function decodeResponse<Schema extends z.ZodType>(
  response: Response,
  schema: Schema,
): Promise<z.output<Schema>> {
  const parsed = schema.safeParse(await response.json().catch(() => undefined));
  if (!parsed.success) throw new GoogleUnavailable("Google returned an invalid response.");
  return parsed.data;
}

function readIdentity(token: string, clientId: string, now: Date): GoogleIdentity {
  // OpenID Connect permits relying on TLS for tokens received directly from the token endpoint.
  try {
    const segments = token.split(".");
    if (segments.length === 3 && segments[1]) {
      const claims = identityClaims.parse(
        JSON.parse(Buffer.from(segments[1], "base64url").toString()),
      );
      if (claims.aud === clientId && claims.exp > now.getTime() / 1000) {
        return { sub: claims.sub, email: claims.email };
      }
    }
  } catch {
    // A malformed token has the same outcome as invalid claims.
  }
  throw new GoogleUnavailable("Google returned an invalid identity.");
}

export function googleCalendarClient(
  config: GoogleCalendarConfig,
  clock: Clock,
  fetchFn: Fetch = fetch,
): GoogleCalendarClient {
  async function tokenRequest<Schema extends z.ZodType>(
    params: Record<string, string>,
    schema: Schema,
  ) {
    const response = await send(fetchFn, TOKEN_URL, {
      method: "POST",
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        ...params,
      }),
    });
    if (!response.ok) {
      const parsed = oauthError.safeParse(await response.json().catch(() => undefined));
      if (response.status === 400 && parsed.success && parsed.data.error === "invalid_grant") {
        throw new GoogleGrantRevoked("Google authorization is no longer valid.");
      }
      throw new GoogleUnavailable("Google did not accept the token request.");
    }
    return decodeResponse(response, schema);
  }

  async function calendarRequest(
    url: string | URL,
    accessToken: string,
    init: RequestInit = {},
    hasSyncToken = false,
  ) {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${accessToken}`);
    const response = await send(fetchFn, url, { ...init, headers });
    if (response.ok) return response;
    if (response.status === 410 && hasSyncToken) {
      throw new GoogleSyncTokenExpired("Google's sync token expired.");
    }
    if (response.status === 403) {
      const parsed = calendarError.safeParse(await response.json().catch(() => undefined));
      if (
        parsed.success &&
        parsed.data.error.errors?.some(({ reason }) => RATE_LIMIT_REASONS.has(reason))
      ) {
        throw new GoogleUnavailable("Google Calendar is rate limited.");
      }
    }
    if (isRejection(response.status)) throw new GoogleRejected(response.status);
    throw new GoogleUnavailable("Google Calendar is unavailable.");
  }

  function accessToken(result: z.infer<typeof accessTokenResponse>): GoogleAccessToken {
    return {
      accessToken: result.access_token,
      expiresAt: new Date(clock.now().getTime() + result.expires_in * 1000),
    };
  }

  async function writeEvent(
    url: string,
    token: string,
    method: "POST" | "PATCH",
    body: EventBody,
    etag?: string,
  ) {
    const headers = new Headers({ "content-type": "application/json" });
    if (etag !== undefined) headers.set("if-match", etag);
    const response = await calendarRequest(url, token, {
      method,
      headers,
      body: JSON.stringify(body),
    });
    return decodeResponse(response, googleEvent);
  }

  return {
    authorizationUrl({ state, codeChallenge }) {
      return endpoint(AUTHORIZATION_URL, {
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: "code",
        scope: GOOGLE_SCOPES.join(" "),
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        access_type: "offline",
        prompt: "consent",
        include_granted_scopes: "true",
        state,
      }).href;
    },
    async exchangeCode({ code, codeVerifier }) {
      const result = await tokenRequest(
        {
          grant_type: "authorization_code",
          redirect_uri: config.redirectUri,
          code,
          code_verifier: codeVerifier,
        },
        codeExchangeResponse,
      );
      return {
        ...accessToken(result),
        refreshToken: result.refresh_token,
        scopes: result.scope
          .split(/\s+/)
          .filter(Boolean)
          .map((scope) =>
            scope === "https://www.googleapis.com/auth/userinfo.email" ? "email" : scope,
          ),
        identity: readIdentity(result.id_token, config.clientId, clock.now()),
      };
    },
    async refreshAccessToken(refreshToken) {
      const result = await tokenRequest(
        {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        },
        accessTokenResponse,
      );
      return accessToken(result);
    },
    async revoke(token, timeoutMs) {
      const response = await send(
        fetchFn,
        REVOCATION_URL,
        {
          method: "POST",
          body: new URLSearchParams({ token }),
        },
        timeoutMs,
      );
      if (!response.ok) throw new GoogleUnavailable("Google did not revoke the authorization.");
    },
    async listCalendarList(token, pageToken) {
      const url = endpoint(`${CALENDAR_API}/users/me/calendarList`, {
        showHidden: "true",
        pageToken,
      });
      return decodeResponse(await calendarRequest(url, token), calendarListPage);
    },
    async listEvents(token, calendarId, { syncToken, pageToken } = {}) {
      const url = endpoint(eventsUrl(calendarId), {
        syncToken,
        pageToken,
        singleEvents: "false",
        showDeleted: "true",
      });
      return decodeResponse(
        await calendarRequest(url, token, {}, syncToken !== undefined),
        eventPage,
      );
    },
    async getEvent(token, calendarId, eventId) {
      const response = await calendarRequest(eventsUrl(calendarId, eventId), token);
      return decodeResponse(response, googleEvent);
    },
    async findInstance(token, calendarId, masterId, originalStart) {
      const seen = new Set<string>();
      let pageToken: string | undefined;
      while (true) {
        const url = endpoint(`${eventsUrl(calendarId, masterId)}/instances`, {
          originalStart,
          showDeleted: "true",
          pageToken,
        });
        const page = await decodeResponse(await calendarRequest(url, token), eventPage);
        if (page.items[0]) return page.items[0];
        pageToken = page.nextPageToken;
        if (!pageToken) return;
        if (seen.has(pageToken)) throw new GoogleUnavailable("Google repeated an instance page.");
        seen.add(pageToken);
      }
    },
    insertEvent(token, calendarId, body) {
      return writeEvent(eventsUrl(calendarId), token, "POST", body);
    },
    patchEvent(token, calendarId, eventId, body, etag) {
      return writeEvent(eventsUrl(calendarId, eventId), token, "PATCH", body, etag);
    },
    async deleteEvent(token, calendarId, eventId, etag) {
      await calendarRequest(eventsUrl(calendarId, eventId), token, {
        method: "DELETE",
        headers: { "if-match": etag },
      });
    },
  };
}

export function logAgendaError(error: unknown, status: number) {
  const kind =
    error instanceof GoogleGrantRevoked
      ? "GoogleGrantRevoked"
      : error instanceof GoogleRejected
        ? "GoogleRejected"
        : error instanceof GoogleUnavailable
          ? "GoogleUnavailable"
          : "Error";
  console.error(kind, status);
}
