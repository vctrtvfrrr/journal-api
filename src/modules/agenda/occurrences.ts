import { and, eq, gt, isNotNull, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { Schema } from "../../http/json";
import {
  type CalendarEventRow,
  type CalendarRow,
  type GoogleConnectionRow,
  calendarEvents,
  calendars,
  googleConnections,
} from "./agenda.table";
import {
  type CalendarAccount,
  canCreateIn,
  eventPermissions,
  publishedCalendars,
} from "./google-event";
import {
  civilDate,
  eventInstant,
  eventPeriod,
  firstVisibleDay,
  type CalendarPeriod,
  type OccurrenceWindow,
} from "./period";
import {
  expandSeries,
  RecurrenceUnsupported,
  repetitionPeriod,
  seriesHasStart,
  type SeriesRule,
} from "./recurrence";
import { encodeVersion, projectionHash } from "./version";

export async function listCalendars(db: BunSQLDatabase): Promise<Schema<"Calendar">[]> {
  const rows = await db
    .select({ calendar: calendars, status: googleConnections.status })
    .from(calendars)
    .innerJoin(googleConnections, eq(googleConnections.id, calendars.connection_id))
    .where(publishedCalendars());
  return rows.map(({ calendar, status }) => ({
    id: calendar.id,
    name: calendar.name,
    color: calendar.color,
    primary: calendar.primary,
    writable: status === "connected" && canCreateIn(calendar),
  }));
}

function readableEvents(db: BunSQLDatabase, condition?: SQL, publishedOnly = true) {
  return db
    .select({ event: calendarEvents, calendar: calendars, connection: googleConnections })
    .from(calendarEvents)
    .innerJoin(calendars, eq(calendars.id, calendarEvents.calendar_id))
    .innerJoin(googleConnections, eq(googleConnections.id, calendars.connection_id))
    .where(
      and(
        publishedOnly ? publishedCalendars() : undefined,
        eq(calendarEvents.cancelled, false),
        eq(calendarEvents.self_declined, false),
        isNull(calendarEvents.series_google_id),
        condition,
      ),
    );
}

export async function readEvent(db: BunSQLDatabase, id: string, publishedOnly = true) {
  const [record] = await readableEvents(db, eq(calendarEvents.id, id), publishedOnly);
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
    connected: connection.status === "connected",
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

export function originalOccurrenceStart(
  event: Pick<CalendarEventRow, "original_start_at" | "original_start_date">,
) {
  if (event.original_start_at) {
    return Temporal.Instant.fromEpochMilliseconds(event.original_start_at.getTime()).toString();
  }
  return event.original_start_date ?? undefined;
}

export function normalizeOccurrenceStart(input: string | undefined, allDay: boolean | null) {
  if (allDay !== true && input?.endsWith("Z")) return eventInstant(input)?.toString();
  if (allDay !== false) return civilDate(input)?.toString();
}

function seriesRule(event: CalendarEventRow): SeriesRule {
  const period = eventPeriod(event);
  if (!period || !event.recurrence) throw new RecurrenceUnsupported();
  return {
    allDay: period.all_day,
    start: period.start,
    end: period.end,
    timeZone: period.all_day ? null : period.time_zone,
    recurrence: event.recurrence,
  };
}

function seriesKey(calendarId: string, googleId: string) {
  return `${calendarId}:${googleId}`;
}

export async function listOccurrences(
  db: BunSQLDatabase,
  window: OccurrenceWindow,
): Promise<Schema<"CalendarOccurrenceList">> {
  const overlaps = overlappingEvents(window);
  // Read masters and exceptions from a single snapshot while sync applies updates.
  const rows = await db
    .select({ event: calendarEvents, overlaps: sql<boolean>`coalesce(${overlaps}, false)` })
    .from(calendarEvents)
    .innerJoin(calendars, eq(calendars.id, calendarEvents.calendar_id))
    .where(
      and(
        publishedCalendars(),
        or(
          isNotNull(calendarEvents.series_google_id),
          and(
            eq(calendarEvents.cancelled, false),
            eq(calendarEvents.self_declined, false),
            or(isNotNull(calendarEvents.recurrence), overlaps),
          ),
        ),
      ),
    );

  const bySeries = Map.groupBy(rows, ({ event }) =>
    event.series_google_id === null ? null : seriesKey(event.calendar_id, event.series_google_id),
  );
  const occurrences: Schema<"CalendarOccurrence">[] = [];
  let incomplete = false;
  for (const { event } of bySeries.get(null) ?? []) {
    if (!event.recurrence) {
      const period = eventPeriod(event);
      if (period) occurrences.push(occurrence(event, period));
      continue;
    }

    const suppressed = new Set<string>();
    for (const { event: exception, overlaps } of bySeries.get(
      seriesKey(event.calendar_id, event.google_id),
    ) ?? []) {
      const originalStart = normalizeOccurrenceStart(
        originalOccurrenceStart(exception),
        event.all_day,
      );
      if (!originalStart) continue;
      suppressed.add(originalStart);
      if (!overlaps || exception.cancelled || exception.self_declined) continue;
      const period = eventPeriod(exception);
      if (period) occurrences.push(occurrence(exception, period, event.id, originalStart));
    }

    try {
      const rule = seriesRule(event);
      const bounds = rule.allDay
        ? { from: window.from, to: window.to }
        : { from: window.start.toISOString(), to: window.end.toISOString() };
      const generated = expandSeries(rule, bounds)
        .filter((start) => !suppressed.has(start))
        .map((start) => occurrence(event, repetitionPeriod(rule, start), event.id, start));
      for (const item of generated) occurrences.push(item);
    } catch (error) {
      if (!(error instanceof RecurrenceUnsupported)) throw error;
      incomplete = true;
    }
  }
  return { occurrences: orderOccurrences(occurrences, window), incomplete };
}

type EventRecord = NonNullable<Awaited<ReturnType<typeof readEvent>>>;

function eventFields(event: CalendarEventRow, period: CalendarPeriod) {
  return {
    ...occurrence(event, period),
    description: event.description,
    html_link: event.html_link,
  };
}

export function eventDetail(
  { event, calendar }: EventRecord,
  period: CalendarPeriod,
  account: CalendarAccount,
): Schema<"CalendarEvent"> {
  return {
    ...eventFields(event, period),
    version: encodeVersion({ kind: "event", etag: event.etag ?? "" }),
    ...eventPermissions(event, calendar, account),
    series: null,
  };
}

export async function seriesExceptions(db: BunSQLDatabase, master: CalendarEventRow) {
  return db
    .select()
    .from(calendarEvents)
    .where(
      and(
        eq(calendarEvents.calendar_id, master.calendar_id),
        eq(calendarEvents.series_google_id, master.google_id),
      ),
    );
}

export function seriesPermissions(
  master: CalendarEventRow,
  exceptions: CalendarEventRow[],
  calendar: CalendarRow,
  account: CalendarAccount,
) {
  const permitted =
    eventPermissions(master, calendar, account).can_edit &&
    exceptions.every(
      (event) => event.cancelled || eventPermissions(event, calendar, account).can_edit,
    );
  return { can_edit: permitted, can_delete: permitted };
}

function seriesDetail(
  master: CalendarEventRow,
  exceptions: CalendarEventRow[],
  calendar: CalendarRow,
  account: CalendarAccount,
): Schema<"CalendarSeries"> {
  return {
    title: eventTitle(master),
    description: master.description,
    location: master.location,
    version: encodeVersion({ kind: "series", etag: master.etag ?? "" }),
    ...seriesPermissions(master, exceptions, calendar, account),
  };
}

export function recurringEventDetail(
  { event: master, calendar }: EventRecord,
  period: CalendarPeriod,
  account: CalendarAccount,
  exceptions: CalendarEventRow[],
  instance?: { originalStart: string; exception?: CalendarEventRow },
): Schema<"CalendarEvent"> {
  const series = seriesDetail(master, exceptions, calendar, account);
  const event = instance?.exception ?? master;
  const fields = eventFields(event, period);
  if (!instance) {
    return {
      ...fields,
      version: series.version,
      can_edit: series.can_edit,
      can_delete: series.can_delete,
      series,
    };
  }
  return {
    ...fields,
    event_id: master.id,
    occurrence_start: instance.originalStart,
    version: instance.exception
      ? encodeVersion({ kind: "event", etag: event.etag ?? "" })
      : encodeVersion({
          kind: "occurrence",
          masterEtag: master.etag ?? "",
          projection: projectionHash(fields),
        }),
    ...eventPermissions(event, calendar, account),
    series,
  };
}

async function readOccurrenceDetail(db: BunSQLDatabase, row: EventRecord, originalStart: string) {
  const master = row.event;
  const exceptions = await seriesExceptions(db, master);
  const exception = exceptions.find((event) => originalOccurrenceStart(event) === originalStart);
  if (exception?.cancelled || exception?.self_declined) return;

  let period: CalendarPeriod | undefined;
  if (exception) {
    period = eventPeriod(exception);
  } else {
    try {
      const rule = seriesRule(master);
      if (seriesHasStart(rule, originalStart)) period = repetitionPeriod(rule, originalStart);
    } catch (error) {
      if (!(error instanceof RecurrenceUnsupported)) throw error;
    }
  }
  if (!period) return;

  return recurringEventDetail(row, period, await calendarAccount(db, row.connection), exceptions, {
    originalStart,
    exception,
  });
}

export async function getEventDetail(
  db: BunSQLDatabase,
  id: string,
  occurrenceStart?: string,
): Promise<Schema<"CalendarEvent"> | "not_found" | "bad_request"> {
  const row = await readEvent(db, id);
  if (!row) return "not_found";
  if (row.event.recurrence) {
    const originalStart = normalizeOccurrenceStart(occurrenceStart, row.event.all_day);
    if (!originalStart) return "bad_request";
    return (await readOccurrenceDetail(db, row, originalStart)) ?? "not_found";
  }
  if (occurrenceStart !== undefined) return "bad_request";

  const period = eventPeriod(row.event);
  if (!period) return "not_found";
  return eventDetail(row, period, await calendarAccount(db, row.connection));
}
