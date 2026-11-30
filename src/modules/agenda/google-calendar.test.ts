import { expect, test } from "bun:test";
import { fakeGoogle, TEST_GOOGLE_CONFIG } from "../../../test/google";
import {
  GoogleRejected,
  GoogleSyncTokenExpired,
  GoogleUnavailable,
  googleCalendarClient,
} from "./google-calendar";

function setup() {
  const clock = { now: () => new Date("2026-11-30T20:00:00Z") };
  const google = fakeGoogle(clock);
  const client = googleCalendarClient(TEST_GOOGLE_CONFIG, clock, google.fetch);
  return { clock, google, client };
}

test("requests offline Calendar access with PKCE and all required scopes", () => {
  const { client } = setup();
  const url = new URL(client.authorizationUrl({ state: "state", codeChallenge: "challenge" }));
  expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: TEST_GOOGLE_CONFIG.clientId,
    redirect_uri: TEST_GOOGLE_CONFIG.redirectUri,
    response_type: "code",
    scope:
      "openid email https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events",
    code_challenge: "challenge",
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state: "state",
  });
});

test("exchanges the code with its verifier and reads the verified identity", async () => {
  const { client, google } = setup();
  const result = await client.exchangeCode({ code: "code", codeVerifier: "verifier" });
  expect(result.identity).toEqual({ sub: "sub-owner", email: "owner@example.com" });
  expect(result.expiresAt).toEqual(new Date("2026-11-30T21:00:00Z"));
  const form = new URLSearchParams(await google.requests[0]!.text());
  expect(form.get("code")).toBe("code");
  expect(form.get("code_verifier")).toBe("verifier");
});

test.each([{ aud: "elsewhere" }, { iss: "https://elsewhere.test" }, { exp: 0 }])(
  "rejects an ID token with invalid claims %j",
  async (claims) => {
    const { client, google, clock } = setup();
    const token = Buffer.from(
      JSON.stringify({
        aud: TEST_GOOGLE_CONFIG.clientId,
        iss: "https://accounts.google.com",
        exp: clock.now().getTime() / 1000 + 3600,
        sub: "owner",
        email: "owner@example.com",
        ...claims,
      }),
    ).toString("base64url");
    google.failNext(
      (request) => new URL(request.url).pathname === "/token",
      Response.json({
        access_token: "access",
        expires_in: 3600,
        scope: "openid email",
        id_token: `x.${token}.x`,
      }),
    );
    await expect(client.exchangeCode({ code: "code", codeVerifier: "verifier" })).rejects.toThrow();
  },
);

test.each([
  [503, "backendError", GoogleUnavailable],
  [429, "rateLimitExceeded", GoogleUnavailable],
  [403, "rateLimitExceeded", GoogleUnavailable],
  [403, "userRateLimitExceeded", GoogleUnavailable],
  [403, "quotaExceeded", GoogleUnavailable],
  [403, "forbidden", GoogleRejected],
] as const)("classifies HTTP %d with reason %s", async (status, reason, error) => {
  const { client, google } = setup();
  google.failNext(() => true, Response.json({ error: { errors: [{ reason }] } }, { status }));
  await expect(client.listCalendarList("access")).rejects.toBeInstanceOf(error);
});

test("sends the incremental list options and recognizes an expired cursor", async () => {
  const { client, google } = setup();
  google.expireSyncTokens("calendar");
  await expect(client.listEvents("access", "calendar", { syncToken: "0" })).rejects.toBeInstanceOf(
    GoogleSyncTokenExpired,
  );
  const query = new URL(google.requests[0]!.url).searchParams;
  expect(Object.fromEntries(query)).toEqual({
    syncToken: "0",
    singleEvents: "false",
    showDeleted: "true",
  });
});

test("rejects a repeated empty instance page", async () => {
  const { client, google } = setup();
  for (let page = 0; page < 2; page++) {
    google.failNext(() => true, Response.json({ nextPageToken: "repeated" }));
  }
  await expect(
    client.findInstance("access", "calendar", "series", "2026-12-02T12:00:00Z"),
  ).rejects.toBeInstanceOf(GoogleUnavailable);
  expect(google.requests).toHaveLength(2);
});

test("sends If-Match and recognizes a stale Event version", async () => {
  const { client, google } = setup();
  google.putEvent("calendar", { id: "event", summary: "Before" });
  await expect(
    client.patchEvent("access", "calendar", "event", { summary: "After" }, "stale"),
  ).rejects.toMatchObject({ status: 412 });
  expect(google.requests[0]!.headers.get("if-match")).toBe("stale");
});

test("times out a Google request after ten seconds", async () => {
  const { clock } = setup();
  const start = performance.now();
  const client = googleCalendarClient(
    TEST_GOOGLE_CONFIG,
    clock,
    (request) =>
      new Promise((_, reject) =>
        request.signal.addEventListener("abort", () => reject(request.signal.reason)),
      ),
  );
  await expect(client.listCalendarList("access")).rejects.toBeInstanceOf(GoogleUnavailable);
  expect(performance.now() - start).toBeGreaterThanOrEqual(9_500);
}, 12_000);
