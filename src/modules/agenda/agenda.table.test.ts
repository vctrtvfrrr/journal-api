import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { withServer } from "../../../test/api";
type TransactionClient = Parameters<Parameters<SQL["begin"]>[1]>[0];

const connectionId = Bun.randomUUIDv7();
const calendarId = Bun.randomUUIDv7();

test("rejects a second Google Connection", async () => {
  await withServer(async ({ sql }) => {
    await sql`INSERT INTO google_connections (id, google_sub, account_email, scopes, status)
      VALUES (${connectionId}, 'first', 'owner@example.com', '{}', 'connected')`;

    await expect(
      (sql as TransactionClient).savepoint(
        (tx) => tx`
      INSERT INTO google_connections (id, google_sub, account_email, scopes, status)
      VALUES (${Bun.randomUUIDv7()}, 'second', 'other@example.com', '{}', 'connected')
    `,
      ),
    ).rejects.toMatchObject({ errno: "23505" });
  });
});

test("deleting a Google Connection removes its Calendars, Events and Creations", async () => {
  await withServer(async ({ sql }) => {
    const eventId = Bun.randomUUIDv7();
    await sql`INSERT INTO google_connections (id, google_sub, account_email, scopes, status)
      VALUES (${connectionId}, 'owner', 'owner@example.com', '{}', 'connected')`;
    await sql`INSERT INTO calendars (id, connection_id, google_id, name, color, time_zone, access_role)
      VALUES (${calendarId}, ${connectionId}, 'calendar', 'Calendar', '#224488', 'UTC', 'owner')`;
    await sql`INSERT INTO calendar_events (id, calendar_id, google_id)
      VALUES (${eventId}, ${calendarId}, 'event')`;
    await sql`INSERT INTO calendar_event_creations
      (idempotency_key, connection_id, fingerprint, event_id, google_id, calendar_id, status)
      VALUES (${Bun.randomUUIDv7()}, ${connectionId}, 'hash', ${eventId}, 'event', ${calendarId}, 'confirmed')`;

    await sql`DELETE FROM google_connections WHERE id = ${connectionId}`;
    expect(await sql`SELECT id FROM calendars`).toEqual([]);
    expect(await sql`SELECT id FROM calendar_events`).toEqual([]);
    expect(await sql`SELECT idempotency_key FROM calendar_event_creations`).toEqual([]);
  });
});

test("rejects duplicate exception starts for the same series", async () => {
  await withServer(async ({ sql }) => {
    await sql`INSERT INTO google_connections (id, google_sub, account_email, scopes, status)
      VALUES (${connectionId}, 'owner', 'owner@example.com', '{}', 'connected')`;
    await sql`INSERT INTO calendars (id, connection_id, google_id, name, color, time_zone, access_role)
      VALUES (${calendarId}, ${connectionId}, 'calendar', 'Calendar', '#224488', 'UTC', 'owner')`;
    await sql`INSERT INTO calendar_events (id, calendar_id, google_id, series_google_id, original_start_date)
      VALUES (${Bun.randomUUIDv7()}, ${calendarId}, 'all-day', 'series', '2026-11-29')`;
    await sql`INSERT INTO calendar_events (id, calendar_id, google_id, series_google_id, original_start_at)
      VALUES (${Bun.randomUUIDv7()}, ${calendarId}, 'timed', 'series', '2026-11-29T00:00:00Z')`;

    await expect(
      (sql as TransactionClient).savepoint(
        (tx) => tx`
      INSERT INTO calendar_events (id, calendar_id, google_id, series_google_id, original_start_date)
      VALUES (${Bun.randomUUIDv7()}, ${calendarId}, 'another-all-day', 'series', '2026-11-29')
    `,
      ),
    ).rejects.toMatchObject({ errno: "23505" });
    await expect(
      (sql as TransactionClient).savepoint(
        (tx) => tx`
      INSERT INTO calendar_events (id, calendar_id, google_id, series_google_id, original_start_at)
      VALUES (${Bun.randomUUIDv7()}, ${calendarId}, 'another-timed', 'series', '2026-11-28T21:00:00-03:00')
    `,
      ),
    ).rejects.toMatchObject({ errno: "23505" });
  });
});
