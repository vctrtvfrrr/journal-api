import type { Schema } from "../../http/json";
import {
  calendarWindow,
  meetsTarget,
  numericResponse,
  type RhythmProjection,
  targetValue,
} from "./rhythm-projection";

type CivilDate = Temporal.PlainDate;
type Period = Schema<"RhythmTargetPeriod">;
type Kind = Schema<"RhythmKind">;
type Direction = Schema<"RhythmDirection">;
type ReportDay = Schema<"RhythmReportDay">;
type ReportBucket = Schema<"RhythmReportBucket">;
type Subperiod = Schema<"RhythmReportSubperiod">;
type Evaluation = Schema<"RhythmReportEvaluation">;
type ProjectedDay = NonNullable<ReturnType<RhythmProjection["day"]>>;
type Share = { numerator: bigint; denominator: bigint };
type TargetWindow = NonNullable<ReturnType<RhythmProjection["targetWindow"]>>;
type NominalDays = Map<Period, { startsOn: CivilDate; count: number }>;

const compare = Temporal.PlainDate.compare;

function earlier(left: CivilDate, right: CivilDate) {
  return compare(left, right) <= 0 ? left : right;
}

function reportState(day: ProjectedDay | undefined): ReportDay["state"] {
  if (!day || day.state === "ended") return "out_of_effect";
  if (day.state === "paused") return "paused";
  return day.expected ? "expected" : "off_schedule";
}

function roundShare(numerator: bigint, denominator: bigint) {
  return (2n * numerator + denominator) / (2n * denominator);
}

function addShares(left: Share, right: Share): Share {
  const numerator = left.numerator * right.denominator + right.numerator * left.denominator;
  const denominator = left.denominator * right.denominator;
  // Reduce the exact sum so the denominator does not grow for every window.
  let divisor = denominator;
  let remainder = numerator % denominator;
  while (remainder !== 0n) {
    [divisor, remainder] = [remainder, divisor % remainder];
  }
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

function evaluate(kind: Kind, direction: Direction, done: bigint, share: Share): Evaluation {
  const threshold = roundShare(share.numerator, share.denominator);
  return {
    direction,
    done: numericResponse(kind, done),
    threshold: numericResponse(kind, threshold),
    met: meetsTarget(direction, done, threshold),
  };
}

function nominalDays(projection: RhythmProjection, window: TargetWindow, cache: NominalDays) {
  const cached = cache.get(window.period);
  if (cached?.startsOn.equals(window.nominalStart)) return cached.count;
  let count = 0;
  for (
    let date = window.nominalStart;
    compare(date, window.nominalEnd) <= 0;
    date = date.add({ days: 1 })
  ) {
    if (projection.nominallyScheduled(date)) count++;
  }
  cache.set(window.period, { startsOn: window.nominalStart, count });
  return count;
}

function targetEvaluations(
  projection: RhythmProjection,
  days: ProjectedDay[],
  bucketEnd: CivilDate,
  nominalDayCache: NominalDays,
): Pick<ReportBucket, "evaluation" | "subperiods"> {
  const { kind } = projection.rhythm;
  if (kind === "scale") return { evaluation: null, subperiods: [] };

  const subperiods: Subperiod[] = [];
  const doneByDirection = { good: 0n, bad: 0n };
  let combined: Share = { numerator: 0n, denominator: 1n };
  for (let index = 0; index < days.length;) {
    const start = days[index]!.date;
    const window = projection.targetWindow(start);
    const target = window && targetValue(window.version, kind);
    if (!window || target === null) {
      index++;
      continue;
    }

    const direction = window.version.direction ?? "good";
    const end = earlier(bucketEnd, window.endsOn);
    let done = 0n;
    let eligible = 0;
    for (; index < days.length && compare(days[index]!.date, end) <= 0; index++) {
      const day = days[index]!;
      if (day.state === "active") done += day.numericValue;
      if (day.expected) eligible++;
    }

    // Off-schedule activity can count in the bucket even when this fragment has no threshold.
    doneByDirection[direction] += done;
    if (eligible === 0) continue;
    const nominal = nominalDays(projection, window, nominalDayCache);
    if (nominal === 0) continue;
    const share = { numerator: target * BigInt(eligible), denominator: BigInt(nominal) };
    combined = addShares(combined, share);
    subperiods.push({
      starts_on: start.toString(),
      ends_on: end.toString(),
      period: window.period,
      eligible_days: eligible,
      nominal_days: nominal,
      evaluation: evaluate(kind, direction, done, share),
    });
  }

  const direction = subperiods[0]?.evaluation.direction;
  const evaluation =
    direction && subperiods.every((part) => part.evaluation.direction === direction)
      ? evaluate(kind, direction, doneByDirection[direction], combined)
      : null;
  return { evaluation, subperiods };
}

function reportTotals(
  rhythm: Schema<"Rhythm">,
  days: ProjectedDay[],
  activeDays: number,
): Schema<"RhythmReportTotals"> {
  switch (rhythm.kind) {
    case "check":
      return { kind: "check", practiced_days: days.filter(({ entry }) => entry !== null).length };
    case "counter": {
      let gross = 0n;
      let active = 0n;
      for (const { state, numericValue } of days) {
        gross += numericValue;
        if (state === "active") active += numericValue;
      }
      return {
        kind: "counter",
        total: numericResponse("counter", gross),
        average:
          activeDays === 0
            ? null
            : numericResponse("counter", roundShare(active, BigInt(activeDays))),
      };
    }
    case "scale": {
      const counts = new Map<string, number>();
      let metDays = 0;
      for (const { entry, dailyMet } of days) {
        if (dailyMet) metDays++;
        if (entry?.type === "scale") {
          counts.set(entry.level_id, (counts.get(entry.level_id) ?? 0) + 1);
        }
      }
      return {
        kind: "scale",
        levels: rhythm.values.map(({ id }) => ({ level_id: id, count: counts.get(id) ?? 0 })),
        met_days: metDays,
      };
    }
    case "tag": {
      const counts = new Map<string, bigint>();
      let total = 0n;
      let markedDays = 0;
      for (const { entry, numericValue } of days) {
        if (entry?.type !== "tag") continue;
        markedDays++;
        total += numericValue;
        for (const { value_id, count } of entry.marks) {
          counts.set(value_id, (counts.get(value_id) ?? 0n) + BigInt(count));
        }
      }
      return {
        kind: "tag",
        total: numericResponse("tag", total),
        marked_days: markedDays,
        values: rhythm.values.map(({ id }) => ({
          value_id: id,
          count: numericResponse("tag", counts.get(id) ?? 0n),
        })),
      };
    }
  }
}

export function projectRhythmReport(
  projection: RhythmProjection,
  first: CivilDate,
  last: CivilDate,
  granularity: Period,
): Schema<"RhythmReport"> {
  const days: ReportDay[] = [];
  const buckets: ReportBucket[] = [];
  const nominalDayCache: NominalDays = new Map();
  for (let date = first; compare(date, last) <= 0;) {
    const start = date;
    const end = earlier(last, calendarWindow(date, granularity).endsOn);
    const facts: ProjectedDay[] = [];
    let active = 0;
    let expected = 0;
    for (; compare(date, end) <= 0; date = date.add({ days: 1 })) {
      const day = projection.day(date);
      if (day) facts.push(day);
      if (day?.state === "active") active++;
      if (day?.expected) expected++;
      days.push({
        date: date.toString(),
        state: reportState(day),
        entry: day?.entry ?? null,
        note: day?.note ?? null,
        daily_met: day?.dailyMet ?? null,
      });
    }
    buckets.push({
      starts_on: start.toString(),
      ends_on: end.toString(),
      active_days: active,
      expected_days: expected,
      totals: reportTotals(projection.rhythm, facts, active),
      ...targetEvaluations(projection, facts, end, nominalDayCache),
    });
  }
  return {
    rhythm: projection.rhythm,
    from: first.toString(),
    to: last.toString(),
    granularity,
    days,
    buckets,
  };
}
