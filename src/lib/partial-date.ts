import { problem } from "../http/problem";

export const DATE_PRECISIONS = ["year", "month", "day", "hour", "minute"] as const;

export type DatePrecision = (typeof DATE_PRECISIONS)[number];

export interface StoredDate {
  date: string;
  date_precision: DatePrecision;
}

// YYYY, YYYY-MM, YYYY-MM-DD, YYYY-MM-DDTHH, or YYYY-MM-DDTHH:MM
const PARTIAL_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2})(?::(\d{2}))?)?)?)?$/;

const API_LENGTH: Record<DatePrecision, number> = {
  year: 4,
  month: 7,
  day: 10,
  hour: 13,
  minute: 16,
};

export function parsePartialDate(text: string): StoredDate | undefined {
  const match = PARTIAL_DATE.exec(text);
  if (!match) return undefined;

  const [, year = "", month, day, hour, minute] = match;
  const givenParts = [year, month, day, hour, minute].filter(Boolean).length;
  const start = {
    year: Number(year),
    month: Number(month ?? 1),
    day: Number(day ?? 1),
    hour: Number(hour ?? 0),
    minute: Number(minute ?? 0),
  };
  if (!isRealMoment(start)) return undefined;

  return {
    date: `${year}-${month ?? "01"}-${day ?? "01"} ${hour ?? "00"}:${minute ?? "00"}:00`,
    date_precision: DATE_PRECISIONS[givenParts - 1]!,
  };
}

export function formatPartialDate({ date, date_precision }: StoredDate) {
  return date.replace(" ", "T").slice(0, API_LENGTH[date_precision]);
}

export function isInFuture({ date }: StoredDate) {
  return date > localNow();
}

export function isRealMoment(moment: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second?: number;
}) {
  return (
    moment.year >= 1 &&
    moment.month >= 1 &&
    moment.month <= 12 &&
    moment.day >= 1 &&
    moment.day <= daysInMonth(moment.year, moment.month) &&
    moment.hour <= 23 &&
    moment.minute <= 59 &&
    (moment.second ?? 0) <= 59
  );
}

function daysInMonth(year: number, month: number) {
  const lastDay = new Date(0);
  lastDay.setUTCFullYear(year, month, 0);
  return lastDay.getUTCDate();
}

function localNow() {
  const now = new Date();
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return (
    `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
  );
}

export function lastMinuteOf({ date, date_precision: precision }: StoredDate) {
  if (precision === "minute") return date;

  const [year, month, day, hour] = date.split(/[- :]/).map(Number) as [
    number,
    number,
    number,
    number,
  ];
  const nextPeriod = new Date(0);
  nextPeriod.setUTCFullYear(
    year + (precision === "year" ? 1 : 0),
    month - 1 + (precision === "month" ? 1 : 0),
    day + (precision === "day" ? 1 : 0),
  );
  nextPeriod.setUTCHours(hour + (precision === "hour" ? 1 : 0), -1);
  return formatMinute(nextPeriod);
}

function formatMinute(moment: Date) {
  const pad = (value: number, length = 2) => String(value).padStart(length, "0");
  return (
    `${pad(moment.getUTCFullYear(), 4)}-${pad(moment.getUTCMonth() + 1)}-${pad(moment.getUTCDate())} ` +
    `${pad(moment.getUTCHours())}:${pad(moment.getUTCMinutes())}:00`
  );
}

export interface DateBounds {
  from?: StoredDate;
  to?: StoredDate;
}

export function parseDateBounds(params: URLSearchParams, example: string): DateBounds | Response {
  const bounds: DateBounds = {};
  for (const name of ["from", "to"] as const) {
    const text = params.get(name);
    if (text === null) continue;
    const bound = parsePartialDate(text);
    if (!bound) {
      return problem(
        400,
        `The ${name} query parameter must be a Partial Date that exists, such as ${example}.`,
      );
    }
    bounds[name] = bound;
  }
  if (bounds.from && bounds.to && bounds.from.date > lastMinuteOf(bounds.to)) {
    return problem(400, "The from query parameter must not start after the end of to.");
  }
  return bounds;
}
