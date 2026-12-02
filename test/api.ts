import type { SQL } from "bun";
import { type BunSQLDatabase, drizzle } from "drizzle-orm/bun-sql/postgres";
import { type GoogleCalendarConfig, masterPasswordHash } from "../src/config";
import { connectDatabase } from "../src/db/client";
import { CONTRACT_VERSION } from "../src/http/contract-version";
import { agendaDependencies } from "../src/modules/agenda/agenda";
import { INBOX_ID } from "../src/modules/projects/projects.table";
import type { Clock } from "../src/lib/clock";
import { openMeteoClient } from "../src/modules/weather/open-meteo";
import { runWeatherCycle } from "../src/modules/weather/weather-cycle";
import { serve } from "../src/server";
import { type ContractClient, contractClient } from "./contract";
import { fakeGoogle, type FakeGoogle } from "./google";
import { TEST_PASSWORD } from "./password";

export interface TestServer {
  api: ContractClient;
  clientFor: (token?: string) => ContractClient;
  cookieClientFor: (token: string, fetchMetadata?: Record<string, string>) => ContractClient;
  login: (name?: string) => Promise<{ id: string; token: string }>;
  loginWithCookie: (name?: string) => Promise<{ id: string; token: string }>;
  url: (path: string) => URL;
  sql: SQL;
  clock: TestClock;
  openMeteo: FakeOpenMeteo;
  runWeatherCycle: () => Promise<void>;
  google: FakeGoogle;
  runCalendarSync: () => Promise<void>;
  waitForCalendarSync: () => Promise<void>;
  restart: () => Promise<void>;
}

export interface TestClock extends Clock {
  set(instant: Date | string): void;
  advance(milliseconds: number): void;
}

export function testClock(start: Date | string = new Date()): TestClock {
  let current = new Date(start);
  return {
    now: () => new Date(current),
    set: (instant) => {
      current = new Date(instant);
    },
    advance: (milliseconds) => {
      current = new Date(current.getTime() + milliseconds);
    },
  };
}

export type OpenMeteoHandler = (url: URL) => Response | Promise<Response>;

export interface FakeOpenMeteo {
  requests: URL[];
  respondWith(handler: OpenMeteoHandler): void;
  fetch(request: Request): Promise<Response>;
}

/** Records every request; answers 503 until a test installs a handler. */
export function fakeOpenMeteo(): FakeOpenMeteo {
  let handler: OpenMeteoHandler = () => new Response(null, { status: 503 });
  const requests: URL[] = [];
  return {
    requests,
    respondWith: (next) => {
      handler = next;
    },
    fetch: async (request) => {
      const url = new URL(request.url);
      requests.push(url);
      return handler(url);
    },
  };
}

export const contractVersion = { "contract-version": CONTRACT_VERSION };

export const TRUSTED_ORIGIN = "https://app.journal.test";
export const SAME_ORIGIN: Record<string, string> = { "sec-fetch-site": "same-origin" };

const TOKEN_COOKIE = /^__Host-journal_token=([^;]+);/;

export function cookieHeader(token: string) {
  return { cookie: `__Host-journal_token=${token}` };
}

export function cookieToken(response: Response) {
  return TOKEN_COOKIE.exec(response.headers.get("set-cookie") ?? "")?.[1];
}

class RollbackTest extends Error {}

/**
 * Runs the test inside a transaction that is always rolled back. The server gets the drizzle
 * transaction, so a transaction opened by a handler becomes a savepoint instead of a COMMIT.
 */
type TestServerOptions = { googleConfig?: GoogleCalendarConfig };

export async function withServer(
  run: (server: TestServer) => Promise<void>,
  options: TestServerOptions = {},
) {
  await using pool = connectDatabase().$client;
  using connection = await pool.reserve();

  try {
    await drizzle({ client: connection }).transaction(async (tx) => {
      await serveTest(tx as unknown as BunSQLDatabase, transactionClient(tx), run, options);
      throw new RollbackTest();
    });
  } catch (error) {
    if (!(error instanceof RollbackTest)) throw error;
  }
}

/**
 * Runs the test against a server with its own connection pool, for requests that must run
 * concurrently. Writes are committed, so the test database is emptied afterwards.
 */
export async function withPooledServer(
  run: (server: TestServer) => Promise<void>,
  options: TestServerOptions = {},
) {
  const db = connectDatabase();
  await using pool = db.$client;
  try {
    await serveTest(db, pool, run, options);
  } finally {
    await pool`TRUNCATE rhythm_marks, rhythm_entries, rhythm_notes, rhythm_ended_periods, rhythm_pauses, rhythm_versions, rhythm_values, rhythms, tasks, notes, notebooks, devices, weather_hours, weather_stays, weather_cities, google_connections, google_oauth_requests, calendars, calendar_events, calendar_event_creations`;
    await pool`DELETE FROM projects WHERE id <> ${INBOX_ID}`;
  }
}

// drizzle has no public accessor for the Bun client behind a transaction.
function transactionClient(tx: unknown): SQL {
  return (tx as { session: { client: SQL } }).session.client;
}

async function serveTest(
  db: BunSQLDatabase,
  sql: SQL,
  run: (server: TestServer) => Promise<void>,
  { googleConfig }: TestServerOptions,
) {
  const clock = testClock();
  const openMeteo = fakeOpenMeteo();
  const google = fakeGoogle(clock);
  const weather = { clock, openMeteo: openMeteoClient(openMeteo.fetch) };
  function start() {
    const agenda = agendaDependencies(db, clock, googleConfig, google.fetch);
    const server = serve(db, {
      ...weather,
      agenda,
      passwordHash: masterPasswordHash(),
      trustedOrigins: [TRUSTED_ORIGIN],
      hostname: "127.0.0.1",
      port: 0,
    });
    return { agenda, server, baseUrl: server.url.href.replace(/\/$/, "") };
  }

  let runtime = start();
  const clientFor = (token?: string) =>
    contractClient(runtime.baseUrl, token ? { authorization: `Bearer ${token}` } : {});
  const cookieClientFor = (token: string, fetchMetadata = SAME_ORIGIN) =>
    contractClient(runtime.baseUrl, { ...cookieHeader(token), ...fetchMetadata });

  async function login(name = "Test device") {
    const { data } = await clientFor().POST("/devices", {
      body: { password: TEST_PASSWORD, name },
    });
    if (!data || !("token" in data)) throw new Error("The login did not return a token.");
    return data;
  }

  async function loginWithCookie(name = "Browser") {
    const { data, response } = await clientFor().POST("/devices", {
      body: { password: TEST_PASSWORD, name, token_delivery: "cookie" },
      headers: SAME_ORIGIN,
    });
    return { id: data!.id, token: cookieToken(response)! };
  }

  try {
    const { token } = await login();
    let api = clientFor(token);
    await run({
      get api() {
        return api;
      },
      clientFor,
      cookieClientFor,
      login,
      loginWithCookie,
      url: (path) => new URL(path, runtime.server.url),
      sql,
      clock,
      openMeteo,
      google,
      runCalendarSync: async () => {
        runtime.agenda.sync.request({ force: true });
        await runtime.agenda.sync.idle();
      },
      waitForCalendarSync: () => runtime.agenda.sync.idle(),
      async restart() {
        await runtime.agenda.sync.idle();
        await runtime.server.stop(true);
        runtime = start();
        api = clientFor(token);
      },
      runWeatherCycle: () => runWeatherCycle(db, weather),
    });
  } finally {
    await runtime.agenda.sync.idle();
    await runtime.server.stop(true);
  }
}

export function errorPointers(problem: unknown) {
  return (problem as { errors: { pointer: string }[] }).errors.map((error) => error.pointer);
}
