import { and, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { AgendaDependencies } from "./agenda";
import {
  type CalendarEventRow,
  type CalendarRow,
  type GoogleConnectionRow,
  calendarEventCreations,
  calendarEvents,
  calendars,
  googleConnections,
} from "./agenda.table";
import { type AgendaTransaction, getGoogleAccess, lockGoogleConnection } from "./connection";
import {
  type GoogleCalendarClient,
  type GoogleEvent,
  GoogleRejected,
  GoogleSyncTokenExpired,
  GoogleUnavailable,
} from "./google-calendar";
import { type CalendarEventValues, isCalendarVisible, toEventValues } from "./google-event";
import { withKeyedLock } from "./keyed-lock";
import { eventInstant } from "./period";

type SyncDependencies = Omit<AgendaDependencies, "sync">;
type EventBatch = { items: Map<string, GoogleEvent | undefined>; token: string; full: boolean };

async function fetchEvents(
  google: GoogleCalendarClient,
  token: string,
  calendarId: string,
  syncToken?: string,
): Promise<EventBatch> {
  const items = new Map<string, GoogleEvent>();
  const seen = new Set<string>();
  let pageToken: string | undefined;
  while (true) {
    const page = await google.listEvents(token, calendarId, { syncToken, pageToken });
    for (const event of page.items) items.set(event.id, event);
    pageToken = page.nextPageToken;
    if (!pageToken) {
      if (!page.nextSyncToken) throw new GoogleUnavailable("Google did not return a sync token.");
      return { items, token: page.nextSyncToken, full: syncToken === undefined };
    }
    if (seen.has(pageToken)) throw new GoogleUnavailable("Google repeated an Event page.");
    seen.add(pageToken);
  }
}

async function fetchEventBatch(google: GoogleCalendarClient, token: string, calendar: CalendarRow) {
  try {
    return await fetchEvents(
      google,
      token,
      calendar.google_id,
      calendar.events_sync_token ?? undefined,
    );
  } catch (error) {
    if (!(error instanceof GoogleSyncTokenExpired)) throw error;
    return fetchEvents(google, token, calendar.google_id);
  }
}

// A JSON array binds one parameter even for Calendars whose batches contain many thousands of IDs.
function textIds(values: Iterable<string>) {
  return sql`(select jsonb_array_elements_text((${JSON.stringify([...values])}::text)::jsonb))`;
}

function eventIsOlder(event: GoogleEvent, old: CalendarEventRow) {
  const updated = eventInstant(event.updated);
  return (
    updated !== undefined &&
    old.google_updated_at !== null &&
    updated.epochMilliseconds < old.google_updated_at.getTime()
  );
}

function matchingConfirmedWrite(event: GoogleEvent, old: CalendarEventRow) {
  return old.cancelled
    ? event.status === "cancelled"
    : event.status !== "cancelled" && !!old.etag && event.etag === old.etag;
}

function cancelledEvent(old: CalendarEventRow): GoogleEvent {
  return {
    id: old.google_id,
    status: "cancelled",
    recurringEventId: old.series_google_id ?? undefined,
    originalStartTime: old.series_google_id
      ? {
          date: old.original_start_date ?? undefined,
          dateTime: old.original_start_at?.toISOString(),
        }
      : undefined,
  };
}

async function reconcileEvents(
  db: BunSQLDatabase,
  access: Awaited<ReturnType<typeof getGoogleAccess>>,
  calendar: CalendarRow,
  batch: EventBatch,
) {
  if (calendar.publish_suspended || (!batch.full && batch.items.size === 0)) return;
  const affected = sql`${calendarEvents.google_id} in ${textIds(batch.items.keys())}`;
  const stored = await db
    .select()
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.calendar_id, calendar.id),
        batch.full ? or(affected, eq(calendarEvents.write_confirmed, true)) : affected,
      ),
    );

  for (const old of stored) {
    const incoming = batch.items.get(old.google_id);
    if (
      incoming &&
      !eventIsOlder(incoming, old) &&
      (!old.write_confirmed || matchingConfirmedWrite(incoming, old))
    )
      continue;
    if (!incoming && (!old.write_confirmed || old.cancelled)) continue;

    // Google's list can lag behind a confirmed write. Resolve the conflict through a resource read.
    try {
      const fresh = await access.google.getEvent(access.token, calendar.google_id, old.google_id);
      if (fresh.id !== old.google_id)
        throw new GoogleUnavailable("Google returned a different Event.");
      batch.items.set(old.google_id, eventIsOlder(fresh, old) ? undefined : fresh);
    } catch (error) {
      if (!(error instanceof GoogleRejected) || (error.status !== 404 && error.status !== 410)) {
        throw error;
      }
      batch.items.set(old.google_id, cancelledEvent(old));
    }
  }
}

const EVENT_DATA_COLUMNS = [
  "series_google_id",
  "original_start_date",
  "original_start_at",
  "cancelled",
  "title",
  "description",
  "location",
  "all_day",
  "start_date",
  "end_date",
  "start_at",
  "end_at",
  "time_zone",
  "recurrence",
  "html_link",
  "etag",
  "google_updated_at",
  "event_type",
  "organizer_self",
  "organizer_email",
  "has_attendees",
  "self_declined",
  "details_hidden",
] as const;

function eventConflictTarget(identity: "google" | "series_date" | "series_instant") {
  const { calendar_id, google_id, series_google_id, original_start_at, original_start_date } =
    calendarEvents;
  if (identity === "series_date") {
    return {
      target: [calendar_id, series_google_id, original_start_date],
      targetWhere: sql`series_google_id is not null and original_start_at is null`,
    };
  }
  if (identity === "series_instant") {
    return {
      target: [calendar_id, series_google_id, original_start_at],
      targetWhere: sql`series_google_id is not null and original_start_at is not null`,
    };
  }
  return { target: [calendar_id, google_id] };
}

export async function upsertCalendarEvents(tx: AgendaTransaction, values: CalendarEventValues[]) {
  const rows = {
    google: new Map<string, CalendarEventValues>(),
    series_date: new Map<string, CalendarEventValues>(),
    series_instant: new Map<string, CalendarEventValues>(),
  };
  for (const row of values) {
    if (!row.series_google_id) {
      rows.google.set(row.google_id, row);
    } else if (row.original_start_at) {
      rows.series_instant.set(JSON.stringify([row.series_google_id, row.original_start_at]), row);
    } else if (row.original_start_date) {
      rows.series_date.set(JSON.stringify([row.series_google_id, row.original_start_date]), row);
    }
  }
  const set = {
    ...Object.fromEntries(
      EVENT_DATA_COLUMNS.map((column) => [column, sql`excluded.${sql.identifier(column)}`]),
    ),
    google_id: sql`excluded.google_id`,
    write_confirmed: sql`${calendarEvents.write_confirmed} or excluded.write_confirmed`,
  };
  for (const identity of ["google", "series_date", "series_instant"] as const) {
    const group = [...rows[identity].values()];
    for (let offset = 0; offset < group.length; offset += 500) {
      await tx
        .insert(calendarEvents)
        .values(group.slice(offset, offset + 500))
        .onConflictDoUpdate({ ...eventConflictTarget(identity), set });
    }
  }
}

async function publishBatch(tx: AgendaTransaction, calendar: CalendarRow, batch: EventBatch) {
  const values = [...batch.items.values()].flatMap((event) =>
    event ? [toEventValues(calendar, event)] : [],
  );
  const removed = values
    .filter(({ series_google_id, cancelled }) => !series_google_id && cancelled)
    .map(({ google_id }) => google_id);
  const baseEvents = values.filter(
    ({ series_google_id, cancelled }) => !series_google_id && !cancelled,
  );
  const stays = and(eq(calendarEvents.calendar_id, calendar.id));
  const keepTombstones = calendar.publish_suspended
    ? undefined
    : eq(calendarEvents.write_confirmed, false);

  if (batch.full) {
    await tx.delete(calendarEvents).where(
      and(
        stays,
        batch.items.size
          ? sql`${calendarEvents.google_id} not in ${textIds(batch.items.keys())}`
          : undefined,
        // Full imports fetch missing confirmed live Events directly. Retain only the deletion markers.
        keepTombstones ? or(keepTombstones, eq(calendarEvents.cancelled, false)) : undefined,
      ),
    );
  }
  if (removed.length) {
    const ids = textIds(removed);
    await tx
      .delete(calendarEvents)
      .where(and(stays, sql`${calendarEvents.series_google_id} in ${ids}`));
    await tx
      .delete(calendarEvents)
      .where(and(stays, sql`${calendarEvents.google_id} in ${ids}`, keepTombstones));
    await tx
      .update(calendarEvents)
      .set({ cancelled: true })
      .where(and(stays, sql`${calendarEvents.google_id} in ${ids}`));
  }

  const observedGoogleIds = [...baseEvents.map(({ google_id }) => google_id), ...removed];
  const reserved =
    observedGoogleIds.length === 0
      ? []
      : await tx
          .select({
            googleId: calendarEventCreations.google_id,
            eventId: calendarEventCreations.event_id,
            status: calendarEventCreations.status,
          })
          .from(calendarEventCreations)
          .where(
            and(
              eq(calendarEventCreations.calendar_id, calendar.id),
              sql`${calendarEventCreations.google_id} in ${textIds(observedGoogleIds)}`,
            ),
          );
  const reservedIds = new Map(reserved.map(({ googleId, eventId }) => [googleId, eventId]));
  await upsertCalendarEvents(
    tx,
    baseEvents.map((event) => ({
      ...event,
      id: reservedIds.get(event.google_id),
      write_confirmed: reservedIds.has(event.google_id),
    })),
  );
  // A synced Event or cancellation can confirm an insert whose response was lost.
  const observedEvents = new Set([
    ...baseEvents.filter(({ all_day }) => all_day !== null).map(({ google_id }) => google_id),
    ...removed,
  ]);
  const observedCreations = reserved
    .filter(({ googleId, status }) => status === "pending" && observedEvents.has(googleId))
    .map(({ googleId }) => googleId);
  if (observedCreations.length) {
    await tx
      .update(calendarEventCreations)
      .set({ status: "confirmed" })
      .where(
        and(
          eq(calendarEventCreations.calendar_id, calendar.id),
          eq(calendarEventCreations.status, "pending"),
          sql`${calendarEventCreations.google_id} in ${textIds(observedCreations)}`,
        ),
      );
  }

  const exceptions = values.filter((event) => event.series_google_id !== null);
  if (exceptions.length) {
    const masterIds = new Set(exceptions.map(({ series_google_id }) => series_google_id!));
    const masters = await tx
      .select({ id: calendarEvents.google_id })
      .from(calendarEvents)
      .where(
        and(
          stays,
          eq(calendarEvents.cancelled, false),
          isNull(calendarEvents.series_google_id),
          sql`${calendarEvents.google_id} in ${textIds(masterIds)}`,
        ),
      );
    const existing = new Set(masters.map(({ id }) => id));
    await upsertCalendarEvents(
      tx,
      exceptions.filter(({ series_google_id }) => existing.has(series_google_id!)),
    );
  }
}

async function removeInaccessibleCalendar(
  db: BunSQLDatabase,
  connection: GoogleConnectionRow,
  target: SQL,
) {
  await db.transaction(async (tx) => {
    if (!(await lockGoogleConnection(tx, connection))) return;
    await tx.delete(calendars).where(target);
    await tx
      .update(googleConnections)
      .set({ list_imported_at: null })
      .where(eq(googleConnections.id, connection.id));
  });
}

export async function syncCalendarEvents(
  db: BunSQLDatabase,
  deps: SyncDependencies,
  connection: GoogleConnectionRow,
  calendar: CalendarRow,
) {
  return withKeyedLock(calendar.id, () => syncCalendarEventsLocked(db, deps, connection, calendar));
}

export async function syncCalendarEventsLocked(
  db: BunSQLDatabase,
  deps: SyncDependencies,
  connection: GoogleConnectionRow,
  calendar: CalendarRow,
) {
  const target = and(eq(calendars.id, calendar.id), eq(calendars.connection_id, connection.id))!;
  const [current] = await db.select().from(calendars).where(target);
  if (!current || !isCalendarVisible(current)) return;

  const currentAccess = and(
    target,
    eq(calendars.access_role, current.access_role),
    eq(calendars.selected, current.selected),
    eq(calendars.hidden, current.hidden),
    eq(calendars.publish_suspended, current.publish_suspended),
  )!;
  const access = await getGoogleAccess(deps, connection);
  let batch;
  try {
    batch = await fetchEventBatch(access.google, access.token, current);
  } catch (error) {
    if (error instanceof GoogleRejected && (error.status === 403 || error.status === 404)) {
      await removeInaccessibleCalendar(db, connection, currentAccess);
    }
    throw error;
  }
  await reconcileEvents(db, access, current, batch);

  await db.transaction(async (tx) => {
    if (!(await lockGoogleConnection(tx, connection))) return;
    const [published] = await tx
      .update(calendars)
      .set({
        events_sync_token: batch.token,
        events_imported_at: deps.clock.now(),
        publish_suspended: false,
      })
      .where(currentAccess)
      .returning({ id: calendars.id });
    if (published) await publishBatch(tx, current, batch);
  });
}
