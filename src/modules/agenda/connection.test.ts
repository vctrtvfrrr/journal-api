import { expect, spyOn, test } from "bun:test";
import { contractVersion, cookieHeader, withServer, type TestServer } from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";
import { TEST_GOOGLE_CONFIG, TEST_GOOGLE_REFRESH_TOKEN } from "../../../test/google";

const CONNECTION = "/calendar/connection";
const AUTHORIZE = "/calendar/connection/authorization";
const CALLBACK = "/calendar/connection/callback";
const OAUTH_COOKIE = "__Host-journal_google_oauth";
const OWNER = { sub: "sub-owner", email: "owner@example.com" };

function withGoogle(run: (server: TestServer) => Promise<void>) {
  return withServer(run, { googleConfig: TEST_GOOGLE_CONFIG });
}

async function authorize(server: TestServer, token?: string) {
  const client = token === undefined ? server.api : server.clientFor(token);
  const { data, response } = await client.POST(AUTHORIZE);
  expect(response.status).toBe(200);
  const cookie = response.headers.get("set-cookie")!;
  const url = new URL(data!.authorization_url);
  return { cookie, state: url.searchParams.get("state")!, binding: cookie.split(";")[0]! };
}

async function callback(
  server: TestServer,
  query: Record<string, string>,
  outcome: "connected" | "denied" | "failed" | "account_mismatch",
  binding?: string,
) {
  const url = server.url(CALLBACK);
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    redirect: "manual",
    headers: binding ? { cookie: binding } : {},
  });
  await expectContractResponse("GET", CALLBACK, response.clone());
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe(`/agenda/settings?google=${outcome}`);
  if (outcome === "connected") await server.waitForCalendarSync();
  return response;
}

async function connect(server: TestServer) {
  const { state, binding } = await authorize(server);
  await callback(server, { state, code: "oauth-code" }, "connected", binding);
}

async function makeCalendar(server: TestServer) {
  const id = Bun.randomUUIDv7();
  await server.sql`INSERT INTO calendars (id, connection_id, google_id, name, color, time_zone, access_role)
    SELECT ${id}, id, 'google-calendar', 'Main', '#224488', 'UTC', 'owner'
    FROM google_connections`;
  return id;
}

test("returns not_configured and rejects authorization without Google configuration", async () => {
  await withServer(async ({ api }) => {
    const { data, response } = await api.GET(CONNECTION);
    expect(response.status).toBe(200);
    expect(data).toEqual({
      status: "not_configured",
      account_email: null,
      sync_in_progress: false,
      has_local_snapshot: false,
      last_synced_at: null,
      last_sync_error: null,
    });

    const denied = await api.POST(AUTHORIZE);
    expect(denied.response.status).toBe(409);
    expect(denied.error?.detail).toBe("Google Calendar is not configured.");
  });
});

test("returns not_connected when Google is configured before the owner connects", async () => {
  await withGoogle(async ({ api }) => {
    const { data } = await api.GET(CONNECTION);
    expect(data?.status).toBe("not_connected");
  });
});

test("returns an authorization URL and a ten-minute browser binding cookie", async () => {
  await withGoogle(async (server) => {
    const { state, binding, cookie } = await authorize(server);
    expect(state).toHaveLength(43);
    expect(binding).toMatch(/^__Host-journal_google_oauth=[\w-]{43}$/);
    expect(cookie).toBe(`${binding}; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax`);
  });
});

test("rejects authorization from an untrusted origin using the session cookie", async () => {
  await withGoogle(async ({ loginWithCookie, url }) => {
    const { token } = await loginWithCookie();
    const response = await fetch(url(AUTHORIZE), {
      method: "POST",
      headers: { ...contractVersion, ...cookieHeader(token), "sec-fetch-site": "cross-site" },
    });
    await expectContractResponse("POST", AUTHORIZE, response.clone());
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

test("only the exact GET callback bypasses auth and Contract-Version", async () => {
  await withGoogle(async (server) => {
    const { state, binding } = await authorize(server);
    const query = `?state=${state}&code=oauth-code`;
    for (const [method, path] of [
      ["HEAD", CALLBACK],
      ["POST", CALLBACK],
      ["GET", CALLBACK + "/"],
    ] as const) {
      const rejected = await fetch(server.url(path + query), {
        method,
        redirect: "manual",
        headers: { cookie: binding },
      });
      expect(rejected.status).toBe(400);
      expect(rejected.headers.get("contract-version")).toBe(contractVersion["contract-version"]);
      expect(rejected.headers.get("location")).toBeNull();
      const unauthorized = await fetch(server.url(path + query), {
        method,
        redirect: "manual",
        headers: { cookie: binding, ...contractVersion },
      });
      expect(unauthorized.status).toBe(401);
    }

    const response = await callback(
      server,
      { state, code: "oauth-code", next: "https://elsewhere.test" },
      "connected",
      binding,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

test("stores a sealed refresh token and reports the connected account", async () => {
  await withGoogle(async (server) => {
    await connect(server);
    const [connection] = await server.sql`SELECT refresh_token FROM google_connections`;
    expect(connection.refresh_token).toMatch(/^v1\./);
    expect(connection.refresh_token).not.toContain(TEST_GOOGLE_REFRESH_TOKEN);
    const { data } = await server.api.GET(CONNECTION);
    expect(data).toMatchObject({
      status: "connected",
      account_email: OWNER.email,
      has_local_snapshot: true,
    });
  });
});

test("rejects replayed state and keeps the current connection", async () => {
  await withGoogle(async (server) => {
    const { state, binding } = await authorize(server);
    await callback(server, { state, code: "oauth-code" }, "connected", binding);
    await callback(server, { state, code: "oauth-code" }, "failed", binding);
    expect((await server.api.GET(CONNECTION)).data?.status).toBe("connected");
  });
});

test("consumes expired state after eleven minutes", async () => {
  await withGoogle(async (server) => {
    const { state, binding } = await authorize(server);
    server.clock.advance(11 * 60_000);
    await callback(server, { state, code: "oauth-code" }, "failed", binding);
    expect(await server.sql`SELECT id FROM google_oauth_requests`).toEqual([]);
  });
});

test("rejects a callback without the browser cookie or with the wrong binding", async () => {
  await withGoogle(async (server) => {
    const first = await authorize(server);
    await callback(server, { state: first.state, code: "oauth-code" }, "failed");
    const second = await authorize(server);
    await callback(
      server,
      { state: second.state, code: "oauth-code" },
      "failed",
      `${OAUTH_COOKIE}=wrong`,
    );
    await callback(server, { state: second.state, code: "oauth-code" }, "failed", second.binding);
    expect(server.google.requests).toHaveLength(0);
  });
});

test("rejects a callback after the starting Device was revoked", async () => {
  await withGoogle(async (server) => {
    const starting = await server.login("Starting Device");
    const { state, binding } = await authorize(server, starting.token);
    await server.api.DELETE("/devices/{id}", { params: { path: { id: starting.id } } });
    await callback(server, { state, code: "oauth-code" }, "failed", binding);
    expect(server.google.requests).toHaveLength(0);
  });
});

test("rejects a callback if the connection generation has changed", async () => {
  await withGoogle(async (server) => {
    await connect(server);
    const calls = server.google.requests.length;
    const { state, binding } = await authorize(server);
    await server.sql`UPDATE google_connections SET generation = generation + 1`;
    await callback(server, { state, code: "oauth-code" }, "failed", binding);
    expect(server.google.requests).toHaveLength(calls);
  });
});

test("replaces the pending authorization when the owner starts another", async () => {
  await withGoogle(async (server) => {
    const first = await authorize(server);
    const second = await authorize(server);
    await callback(server, { state: first.state, code: "oauth-code" }, "failed", first.binding);
    await callback(
      server,
      { state: second.state, code: "oauth-code" },
      "connected",
      second.binding,
    );
  });
});

test("rejects partial consent while preserving the existing connection", async () => {
  await withGoogle(async (server) => {
    await connect(server);
    const before = await server.sql`SELECT * FROM google_connections`;
    server.google.account(OWNER, [
      "openid",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    ]);
    const { state, binding } = await authorize(server);
    await callback(server, { state, code: "oauth-code" }, "failed", binding);
    expect(await server.sql`SELECT * FROM google_connections`).toEqual(before);
  });
});

test("redirects a bound access_denied callback without exchanging a code", async () => {
  await withGoogle(async (server) => {
    const { state, binding } = await authorize(server);
    await callback(server, { state, error: "access_denied" }, "denied", binding);
    expect(server.google.requests).toHaveLength(0);
  });
});

test.each(["connected", "revoked"])(
  "rejects a different account while the current connection is %s",
  async (status) => {
    await withGoogle(async (server) => {
      await connect(server);
      const id = await makeCalendar(server);
      await server.sql`UPDATE google_connections SET status = ${status}`;
      server.google.account({ sub: "another-sub", email: OWNER.email });
      const { state, binding } = await authorize(server);
      await callback(server, { state, code: "oauth-code" }, "account_mismatch", binding);
      expect((await server.api.GET(CONNECTION)).data?.status).toBe(status);
      expect(await server.sql`SELECT id FROM calendars`).toEqual([{ id }]);
    });
  },
);

test("reconnects by sub, keeping the Calendar UUIDs and updating the account email", async () => {
  await withGoogle(async (server) => {
    await connect(server);
    const id = await makeCalendar(server);
    await server.sql`UPDATE calendars SET events_imported_at = now()`;
    await server.sql`UPDATE google_connections SET status = 'revoked', refresh_token = null`;
    server.google.addCalendar({ id: "google-calendar", accessRole: "owner", selected: true });
    const email = "changed@example.com";
    server.google.account({ ...OWNER, email });
    await connect(server);
    expect(await server.sql`SELECT id FROM calendars`).toEqual([{ id }]);
    expect((await server.api.GET(CONNECTION)).data).toMatchObject({
      status: "connected",
      account_email: email,
      has_local_snapshot: true,
    });
    expect(await server.sql`SELECT generation FROM google_connections`).toEqual([
      { generation: 2 },
    ]);
  });
});

test("disconnect removes the local copy and pending authorization even when revoke fails", async () => {
  await withGoogle(async (server) => {
    await connect(server);
    await makeCalendar(server);
    const { state, binding } = await authorize(server);
    server.google.failNext((request) => new URL(request.url).pathname === "/revoke", "network");
    const { response } = await server.api.DELETE(CONNECTION);
    expect(response.status).toBe(204);
    expect(await server.sql`SELECT id FROM google_connections`).toEqual([]);
    expect(await server.sql`SELECT id FROM calendars`).toEqual([]);
    expect((await server.api.GET(CONNECTION)).data?.status).toBe("not_connected");
    await callback(server, { state, code: "oauth-code" }, "failed", binding);
    const revocation = server.google.requests.find(
      (request) => new URL(request.url).pathname === "/revoke",
    );
    expect(new URLSearchParams(await revocation!.text()).get("token")).toBe(
      TEST_GOOGLE_REFRESH_TOKEN,
    );
  });
});

test("the public callback redacts an OAuth state database failure", async () => {
  await withGoogle(async (server) => {
    const { state, binding } = await authorize(server);
    await server.sql`ALTER TABLE google_oauth_requests RENAME TO unavailable_oauth_requests`;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const url = server.url("/calendar/connection/callback");
      url.searchParams.set("state", state);
      url.searchParams.set("code", "secret-code");
      const response = await fetch(url, {
        redirect: "manual",
        headers: { cookie: binding },
      });
      await expectContractResponse("GET", "/calendar/connection/callback", response.clone());
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(logged.mock.calls).toEqual([["Error", 500]]);
    } finally {
      logged.mockRestore();
    }
  });
});

test("redacts callback errors and guarded Agenda database errors", async () => {
  await withGoogle(async (server) => {
    const { state, binding } = await authorize(server);
    const code = "secret-code";
    const providerPayload = "secret-google-payload";
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      server.google.failNext(
        () => true,
        Response.json({ error: providerPayload }, { status: 503 }),
      );
      await callback(server, { state, code }, "failed", binding);

      await server.sql`ALTER TABLE google_connections RENAME TO hidden_connections`;
      expect((await server.api.GET(CONNECTION)).response.status).toBe(500);

      const output = JSON.stringify(logged.mock.calls);
      expect(logged).toHaveBeenCalled();
      for (const secret of [code, state, binding, providerPayload, "google_connections"]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      logged.mockRestore();
    }
  });
});
