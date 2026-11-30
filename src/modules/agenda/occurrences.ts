import { and, eq, gt, isNotNull, isNull, lt, or, type SQL } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Schema } from "../../http/json";
import {
  type CalendarEventRow,
  type GoogleConnectionRow,
  calendarEvents,
  calendars,
  googleConnections,
} from "./agenda.table";
import {
  type CalendarAccount,
  canCreateIn,
  eventPermissions,
  visibleCalendars,
} from "./google-event";
import { type CalendarPeriod, type OccurrenceWindow, eventPeriod, firstVisibleDay } from "./period";
import { encodeVersion } from "./version";

export function publishedCalendars() {
  return and(
    visibleCalendars(),
    isNotNull(calendars.events_imported_at),
    eq(calendars.publish_suspended, false),
  );
}

export async function listCalendars(db: BunSQLDatabase): Promise<Schema<"Calendar">[]> {
  const rows = await db.select().from(calendars).where(publishedCalendars());
  return rows.map((calendar) => ({
    id: calendar.id,
    name: calendar.name,
    color: calendar.color,
    primary: calendar.primary,
    writable: canCreateIn(calendar),
  }));
}

function readableEvents(db: BunSQLDatabase, condition?: SQL) {
  return db
    .select({ event: calendarEvents, calendar: calendars, connection: googleConnections })
    .from(calendarEvents)
    .innerJoin(calendars, eq(calendars.id, calendarEvents.calendar_id))
    .innerJoin(googleConnections, eq(googleConnections.id, calendars.connection_id))
    .where(
      and(
        publishedCalendars(),
        eq(calendarEvents.cancelled, false),
        eq(calendarEvents.self_declined, false),
        isNull(calendarEvents.series_google_id),
        condition,
      ),
    );
}

export async function readEvent(db: BunSQLDatabase, id: string) {
  const [record] = await readableEvents(db, eq(calendarEvents.id, id));
  return record;
}

export async function calendarAccount(
  db: BunSQLDatabase,
  connection: GoogleConnectionRow,
): Promise<CalendarAccount> {
  const owned = await db
    .select({ googleId: calendars.google_id })
    .from(calendars)
    .where(and(eq(calendars.connection_id, connection.id), eq(calendars.access_role, "owner")));
  return {
    email: connection.account_email,
    ownedCalendarGoogleIds: new Set(owned.map(({ googleId }) => googleId.toLowerCase())),
  };
}

export function eventTitle(event: CalendarEventRow) {
  return event.title ?? (event.details_hidden ? "Busy" : "");
}

export function overlappingEvents(window: OccurrenceWindow) {
  return or(
    and(
      eq(calendarEvents.all_day, true),
      lt(calendarEvents.start_date, window.to),
      gt(calendarEvents.end_date, window.from),
    ),
    window.start < window.end
      ? and(
          eq(calendarEvents.all_day, false),
          lt(calendarEvents.start_at, window.end),
          gt(calendarEvents.end_at, window.start),
        )
      : undefined,
  );
}

function compareText(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function orderOccurrences(
  occurrences: Schema<"CalendarOccurrence">[],
  window: OccurrenceWindow,
) {
  return occurrences
    .map((occurrence) => ({
      occurrence,
      day: firstVisibleDay(occurrence.period, window),
    }))
    .sort(
      ({ occurrence: left, day: leftDay }, { occurrence: right, day: rightDay }) =>
        compareText(leftDay, rightDay) ||
        Number(right.period.all_day) - Number(left.period.all_day) ||
        compareText(left.period.start, right.period.start) ||
        compareText(left.event_id, right.event_id) ||
        compareText(left.occurrence_start ?? "", right.occurrence_start ?? ""),
    )
    .map(({ occurrence }) => occurrence);
}

export function occurrence(
  event: CalendarEventRow,
  period: CalendarPeriod,
  eventId = event.id,
  occurrenceStart: string | null = null,
): Schema<"CalendarOccurrence"> {
  return {
    event_id: eventId,
    occurrence_start: occurrenceStart,
    calendar_id: event.calendar_id,
    title: eventTitle(event),
    location: event.location,
    period,
  };
}

export async function listOccurrences(
  db: BunSQLDatabase,
  window: OccurrenceWindow,
): Promise<Schema<"CalendarOccurrenceList">> {
  const rows = await readableEvents(
    db,
    and(isNull(calendarEvents.recurrence), overlappingEvents(window)),
  );
  const occurrences = rows.flatMap(({ event }) => {
    const period = eventPeriod(event);
    return period ? [occurrence(event, period)] : [];
  });
  return { occurrences: orderOccurrences(occurrences, window), incomplete: false };
}

export function eventDetail(
  row: NonNullable<Awaited<ReturnType<typeof readEvent>>>,
  period: CalendarPeriod,
  account: CalendarAccount,
): Schema<"CalendarEvent"> {
  const { event, calendar } = row;
  return {
    ...occurrence(event, period),
    description: event.description,
    html_link: event.html_link,
    version: encodeVersion({ kind: "event", etag: event.etag ?? "" }),
    ...eventPermissions(event, calendar, account),
    series: null,
  };
}

export async function getEventDetail(
  db: BunSQLDatabase,
  id: string,
  occurrenceStart: string | undefined,
): Promise<Schema<"CalendarEvent"> | "not_found" | "bad_request"> {
  const row = await readEvent(db, id);
  if (!row) return "not_found";
  if (row.event.recurrence) return occurrenceStart === undefined ? "bad_request" : "not_found";
  if (occurrenceStart !== undefined) return "bad_request";

  const period = eventPeriod(row.event);
  if (!period) return "not_found";
  return eventDetail(row, period, await calendarAccount(db, row.connection));
}
