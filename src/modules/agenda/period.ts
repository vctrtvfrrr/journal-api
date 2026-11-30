import type { Schema } from "../../http/json";
import type { CalendarEventRow } from "./agenda.table";

const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const IANA_TIME_ZONE = /^[a-z][a-z0-9_./+-]{0,63}$/i;
const OFFSET_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i;

export function civilDate(value: string | undefined) {
  if (!value || !CIVIL_DATE.test(value)) return;
  try {
    return Temporal.PlainDate.from(value);
  } catch {
    return undefined;
  }
}

export function eventInstant(value: string | undefined) {
  if (!value || !OFFSET_DATE_TIME.test(value)) return;
  try {
    return Temporal.Instant.from(value);
  } catch {
    return undefined;
  }
}

export function isTimeZone(value: string | undefined): value is string {
  if (!value || !IANA_TIME_ZONE.test(value)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export type CalendarPeriod = Schema<"CalendarPeriod">;

export function eventPeriod(event: CalendarEventRow): CalendarPeriod | undefined {
  if (event.all_day && event.start_date && event.end_date) {
    return { all_day: true, start: event.start_date, end: event.end_date };
  }
  if (event.all_day === false && event.start_at && event.end_at && event.time_zone) {
    return {
      all_day: false,
      start: event.start_at.toISOString(),
      end: event.end_at.toISOString(),
      time_zone: event.time_zone,
    };
  }
}

export type OccurrenceWindow = {
  from: string;
  to: string;
  timeZone: string;
  start: Date;
  end: Date;
};

export function occurrenceWindow(query: URLSearchParams): OccurrenceWindow | undefined {
  const from = civilDate(query.get("from") ?? undefined);
  const to = civilDate(query.get("to") ?? undefined);
  const timeZone = query.get("time_zone") ?? undefined;
  if (!from || !to || !isTimeZone(timeZone)) return;

  const days = from.until(to).days;
  if (days < 1 || days > 62) return;
  return {
    from: from.toString(),
    to: to.toString(),
    timeZone,
    start: new Date(from.toZonedDateTime(timeZone).epochMilliseconds),
    end: new Date(to.toZonedDateTime(timeZone).epochMilliseconds),
  };
}

export function firstVisibleDay(period: CalendarPeriod, window: OccurrenceWindow) {
  const start = period.all_day
    ? period.start
    : Temporal.Instant.from(period.start)
        .toZonedDateTimeISO(window.timeZone)
        .toPlainDate()
        .toString();
  return start < window.from ? window.from : start;
}
