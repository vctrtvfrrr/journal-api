import { RRuleTemporal } from "rrule-temporal";
import { civilDate, eventInstant, isTimeZone, type CalendarPeriod } from "./period";

export type SeriesRule = {
  allDay: boolean;
  start: string;
  end: string;
  timeZone: string | null;
  recurrence: string[];
};

type SeriesWindow = { from: string; to: string };

export class RecurrenceUnsupported extends Error {
  constructor() {
    super("The series recurrence cannot be expanded.");
    this.name = "RecurrenceUnsupported";
  }
}

const RULE_PARTS = new Set([
  "FREQ",
  "UNTIL",
  "COUNT",
  "INTERVAL",
  "BYSECOND",
  "BYMINUTE",
  "BYHOUR",
  "BYDAY",
  "BYMONTHDAY",
  "BYYEARDAY",
  "BYWEEKNO",
  "BYMONTH",
  "BYSETPOS",
  "WKST",
]);
const BASIC_DATE = /^(\d{4})(\d{2})(\d{2})$/;
const BASIC_DATE_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/;
const MAX_RULE_ITERATIONS = 100_000;

function seriesInstant(allDay: boolean, value: string) {
  const result = allDay
    ? civilDate(value)?.toZonedDateTime("UTC").toInstant()
    : eventInstant(value);
  if (!result) throw new RecurrenceUnsupported();
  return result;
}

function seriesStart(allDay: boolean, instant: Temporal.Instant) {
  return allDay ? instant.toZonedDateTimeISO("UTC").toPlainDate().toString() : instant.toString();
}

function seriesDuration(rule: SeriesRule) {
  const start = seriesInstant(rule.allDay, rule.start);
  const end = seriesInstant(rule.allDay, rule.end);
  const duration = end.epochNanoseconds - start.epochNanoseconds;
  if (duration <= 0n) throw new RecurrenceUnsupported();
  return duration;
}

export function repetitionPeriod(rule: SeriesRule, originalStart: string): CalendarPeriod {
  const start = seriesInstant(rule.allDay, originalStart);
  const end = Temporal.Instant.fromEpochNanoseconds(start.epochNanoseconds + seriesDuration(rule));
  if (rule.allDay) {
    return { all_day: true, start: originalStart, end: seriesStart(true, end) };
  }
  if (!rule.timeZone) throw new RecurrenceUnsupported();
  return {
    all_day: false,
    start: start.toString({ fractionalSecondDigits: 3 }),
    end: end.toString({ fractionalSecondDigits: 3 }),
    time_zone: rule.timeZone,
  };
}

function parseDateValues(values: string, params: string[], rule: SeriesRule) {
  let zone = rule.timeZone ?? "UTC";
  let explicitZone = false;
  let type: string | undefined;
  for (const param of params) {
    const [name, value, extra] = param.split("=");
    if (!value || extra !== undefined) throw new RecurrenceUnsupported();
    switch (name?.toUpperCase()) {
      case "TZID": {
        if (explicitZone || rule.allDay || !isTimeZone(value)) throw new RecurrenceUnsupported();
        zone = value;
        explicitZone = true;
        break;
      }
      case "VALUE": {
        if (type !== undefined) throw new RecurrenceUnsupported();
        type = value.toUpperCase();
        break;
      }
      default:
        throw new RecurrenceUnsupported();
    }
  }

  if (type && type !== (rule.allDay ? "DATE" : "DATE-TIME")) throw new RecurrenceUnsupported();
  return values.split(",").map((value) => {
    if (rule.allDay) {
      if (!BASIC_DATE.test(value)) throw new RecurrenceUnsupported();
      return seriesInstant(true, value.replace(BASIC_DATE, "$1-$2-$3"));
    }
    const match = BASIC_DATE_TIME.exec(value.toUpperCase());
    if (!match || (explicitZone && match[7])) throw new RecurrenceUnsupported();
    const local = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
    return match[7]
      ? seriesInstant(false, `${local}Z`)
      : Temporal.PlainDateTime.from(local).toZonedDateTime(zone).toInstant();
  });
}

function recurrenceRule(value: string, rule: SeriesRule, start: Temporal.Instant) {
  const parts = new Set<string>();
  for (const part of value.split(";")) {
    const [name, option, extra] = part.split("=");
    if (!name || !RULE_PARTS.has(name) || parts.has(name) || !option || extra !== undefined) {
      throw new RecurrenceUnsupported();
    }
    if (name === "COUNT" && Number(option) <= 0) throw new RecurrenceUnsupported();
    if (name === "UNTIL" && !(rule.allDay ? BASIC_DATE : /^(\d{8})T\d{6}Z$/).test(option)) {
      throw new RecurrenceUnsupported();
    }
    parts.add(name);
  }

  const options = {
    strict: true,
    includeDtstart: false,
    maxIterations: MAX_RULE_ITERATIONS,
    maxCandidateEvaluations: MAX_RULE_ITERATIONS,
    temporal: Temporal,
  };
  if (rule.allDay) {
    const date = rule.start.replaceAll("-", "");
    return new RRuleTemporal({
      ...options,
      rruleString: `DTSTART;VALUE=DATE:${date}\nRRULE:${value}`,
    });
  }
  const timeZone = rule.timeZone ?? undefined;
  if (!isTimeZone(timeZone)) throw new RecurrenceUnsupported();
  return new RRuleTemporal({
    ...options,
    rruleString: value,
    dtstart: start.toZonedDateTimeISO(timeZone),
  });
}

function collectStarts(rule: SeriesRule, from: Temporal.Instant, to: Temporal.Instant) {
  try {
    const start = seriesInstant(rule.allDay, rule.start);
    const lower = from.toZonedDateTimeISO("UTC");
    const upper = to.toZonedDateTimeISO("UTC");
    const included = new Set<string>();
    const excluded = new Set<string>();
    const add = (set: Set<string>, instant: Temporal.Instant) => {
      if (
        Temporal.Instant.compare(instant, from) >= 0 &&
        Temporal.Instant.compare(instant, to) <= 0
      ) {
        set.add(seriesStart(rule.allDay, instant));
      }
    };
    if (!rule.allDay && !isTimeZone(rule.timeZone ?? undefined)) throw new RecurrenceUnsupported();
    add(included, start);

    for (const line of rule.recurrence) {
      const colon = line.indexOf(":");
      if (colon < 0) throw new RecurrenceUnsupported();
      const [property, ...params] = line.slice(0, colon).split(";");
      const name = property?.toUpperCase();
      const value = line.slice(colon + 1);
      switch (name) {
        case "RRULE":
        case "EXRULE": {
          if (params.length) throw new RecurrenceUnsupported();
          const recurrence = recurrenceRule(value.toUpperCase(), rule, start);
          const starts = recurrence.between(lower, upper, true);
          for (const date of starts) add(name === "RRULE" ? included : excluded, date.toInstant());
          break;
        }
        case "RDATE":
        case "EXDATE": {
          const dates = parseDateValues(value, params, rule);
          for (const date of dates) add(name === "RDATE" ? included : excluded, date);
          break;
        }
        default:
          throw new RecurrenceUnsupported();
      }
    }
    for (const start of excluded) included.delete(start);
    return included;
  } catch {
    throw new RecurrenceUnsupported();
  }
}

export function expandSeries(rule: SeriesRule, window: SeriesWindow): string[] {
  const from = seriesInstant(rule.allDay, window.from);
  const to = seriesInstant(rule.allDay, window.to);
  if (Temporal.Instant.compare(from, to) >= 0) return [];

  const duration = seriesDuration(rule);
  const lower = Temporal.Instant.fromEpochNanoseconds(from.epochNanoseconds - duration);
  return [...collectStarts(rule, lower, to)]
    .map((start) => seriesInstant(rule.allDay, start))
    .filter(
      (start) =>
        Temporal.Instant.compare(start, to) < 0 &&
        start.epochNanoseconds + duration > from.epochNanoseconds,
    )
    .sort(Temporal.Instant.compare)
    .map((start) => seriesStart(rule.allDay, start));
}

export function seriesHasStart(rule: SeriesRule, originalStart: string) {
  const instant = seriesInstant(rule.allDay, originalStart);
  return collectStarts(rule, instant, instant).has(seriesStart(rule.allDay, instant));
}
