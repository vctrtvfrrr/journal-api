import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { type CalendarEventRow, type CalendarRow, calendarEvents, calendars } from "./agenda.table";

import type { GoogleEvent } from "./google-calendar";
import { civilDate, eventInstant, isTimeZone } from "./period";

export const WRITABLE_CALENDAR_ROLES = ["writer", "owner", "writerWithoutPrivateAccess"];
export const READABLE_CALENDAR_ROLES = ["reader", ...WRITABLE_CALENDAR_ROLES];

export function isCalendarVisible(calendar: CalendarRow) {
  return (
    calendar.selected && !calendar.hidden && READABLE_CALENDAR_ROLES.includes(calendar.access_role)
  );
}

export function visibleCalendars() {
  return and(
    eq(calendars.selected, true),
    eq(calendars.hidden, false),
    inArray(calendars.access_role, READABLE_CALENDAR_ROLES),
  );
}

export function publishedCalendars() {
  return and(
    visibleCalendars(),
    isNotNull(calendars.events_imported_at),
    eq(calendars.publish_suspended, false),
  );
}

export function canCreateIn(calendar: CalendarRow) {
  return isCalendarVisible(calendar) && WRITABLE_CALENDAR_ROLES.includes(calendar.access_role);
}

export type CalendarAccount = {
  connected: boolean;
  email: string;
  ownedCalendarGoogleIds: ReadonlySet<string>;
};

export function eventPermissions(
  event: CalendarEventRow,
  calendar: CalendarRow,
  account: CalendarAccount,
) {
  const organizer = event.organizer_email?.toLowerCase();
  const permitted =
    account.connected &&
    canCreateIn(calendar) &&
    event.event_type === "default" &&
    !event.has_attendees &&
    !event.self_declined &&
    !event.details_hidden &&
    !event.cancelled &&
    !!event.etag &&
    !!organizer &&
    (organizer === account.email.toLowerCase() || account.ownedCalendarGoogleIds.has(organizer));

  return { can_edit: permitted, can_delete: permitted };
}

function readGoogleInstant(value: string, timeZone: string) {
  const instant = eventInstant(value);
  if (instant) return new Date(instant.epochMilliseconds);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/i.test(value)) return;
  try {
    return new Date(Temporal.PlainDateTime.from(value).toZonedDateTime(timeZone).epochMilliseconds);
  } catch {
    return undefined;
  }
}

function googlePeriod(calendar: CalendarRow, event: GoogleEvent) {
  const { start, end } = event;
  if (
    start?.date &&
    end?.date &&
    civilDate(start.date) &&
    civilDate(end.date) &&
    end.date > start.date
  ) {
    return { all_day: true, start_date: start.date, end_date: end.date };
  }
  if (start?.dateTime && end?.dateTime) {
    const timeZone = [start.timeZone, end.timeZone, calendar.time_zone].find(isTimeZone) ?? "UTC";
    const startAt = readGoogleInstant(start.dateTime, timeZone);
    const endZone = isTimeZone(end.timeZone) ? end.timeZone : timeZone;
    const endAt = readGoogleInstant(end.dateTime, endZone);
    if (startAt && endAt && endAt > startAt) {
      return { all_day: false, start_at: startAt, end_at: endAt, time_zone: timeZone };
    }
  }
}

function safeHtmlLink(value: string | undefined) {
  const link = value && URL.parse(value);
  return link && link.protocol === "https:" ? link.href : null;
}

export type CalendarEventValues = typeof calendarEvents.$inferInsert;

export function toEventValues(calendar: CalendarRow, event: GoogleEvent) {
  const original = event.originalStartTime;
  const originalZone = [original?.timeZone, calendar.time_zone].find(isTimeZone) ?? "UTC";
  const updated = eventInstant(event.updated);
  const privateDetails =
    (calendar.access_role === "reader" || calendar.access_role === "writerWithoutPrivateAccess") &&
    (event.visibility === "private" || event.visibility === "confidential");
  return {
    calendar_id: calendar.id,
    google_id: event.id,
    series_google_id: event.recurringEventId ?? null,
    original_start_date: civilDate(original?.date)?.toString() ?? null,
    original_start_at: original?.dateTime
      ? (readGoogleInstant(original.dateTime, originalZone) ?? null)
      : null,
    cancelled: event.status === "cancelled",
    title: privateDetails ? null : (event.summary ?? null),
    description: privateDetails ? null : (event.description ?? null),
    location: privateDetails ? null : (event.location ?? null),
    all_day: null as boolean | null,
    start_date: null as string | null,
    end_date: null as string | null,
    start_at: null as Date | null,
    end_at: null as Date | null,
    time_zone: null as string | null,
    ...googlePeriod(calendar, event),
    recurrence: event.recurrence?.length ? event.recurrence : null,
    html_link: safeHtmlLink(event.htmlLink),
    etag: event.etag ?? null,
    google_updated_at: updated ? new Date(updated.epochMilliseconds) : null,
    event_type: event.eventType ?? null,
    organizer_self: event.organizer?.self === true,
    organizer_email: event.organizer?.email ?? null,
    has_attendees: !!event.attendees?.length || event.attendeesOmitted === true,
    self_declined: !!event.attendees?.some(
      (attendee) => attendee.self && attendee.responseStatus === "declined",
    ),
    details_hidden: privateDetails,
  } satisfies CalendarEventValues;
}
