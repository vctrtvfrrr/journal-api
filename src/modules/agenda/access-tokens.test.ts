import { expect, test } from "bun:test";
import { testClock } from "../../../test/api";
import { fakeGoogle, TEST_GOOGLE_CONFIG } from "../../../test/google";
import { accessTokens } from "./access-tokens";
import { GoogleGrantRevoked, googleCalendarClient } from "./google-calendar";

const connection = { id: "connection", generation: 1, refreshToken: "refresh" };

function setup() {
  const clock = testClock("2026-11-30T20:00:00Z");
  const google = fakeGoogle(clock);
  const cache = accessTokens(googleCalendarClient(TEST_GOOGLE_CONFIG, clock, google.fetch), clock);
  return { clock, google, cache };
}

test("shares one refresh among concurrent callers", async () => {
  const { cache, google } = setup();
  const [first, second] = await Promise.all([cache.get(connection), cache.get(connection)]);
  expect(first).toBe(second);
  expect(google.requests).toHaveLength(1);
});

test("refreshes once less than sixty seconds remain", async () => {
  const { clock, google, cache } = setup();
  await cache.get(connection);
  clock.advance(59 * 60 * 1_000);
  await cache.get(connection);
  expect(google.requests).toHaveLength(1);
  clock.advance(1_000);
  await cache.get(connection);
  expect(google.requests).toHaveLength(2);
});

test("propagates invalid_grant and allows another refresh after eviction", async () => {
  const { google, cache } = setup();
  google.failNext(() => true, Response.json({ error: "invalid_grant" }, { status: 400 }));
  await expect(cache.get(connection)).rejects.toBeInstanceOf(GoogleGrantRevoked);
  await expect(cache.get(connection)).resolves.toBeString();
  expect(google.requests).toHaveLength(2);
});

test("forget discards a pending refresh for an old generation", async () => {
  const { google, cache } = setup();
  const stale = cache.get(connection);
  cache.forget(connection.id);
  const current = await cache.get({ ...connection, generation: 2 });
  await stale;
  expect(await cache.get({ ...connection, generation: 2 })).toBe(current);
  expect(google.requests).toHaveLength(2);
});
