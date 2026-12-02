import type { Schema } from "../../http/json";
import { toThousandths } from "./rhythm-input";

type CivilDate = Temporal.PlainDate;
type Version = Schema<"RhythmVersion">;
type Period = Schema<"RhythmTargetPeriod">;
type EffectiveVersion = { startsOn: CivilDate; version: Version };
type Kind = Schema<"RhythmKind">;
type Entry = Schema<"RhythmEntry">;
type Note = Schema<"RhythmNote">;
type Interval = { startsOn: CivilDate; endsOn: CivilDate | null };

const compare = Temporal.PlainDate.compare;
const monthsPerPeriod = { month: 1, quarter: 3, semester: 6, year: 12 } as const;
const weekdays = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

function interval({ starts_on, ends_on }: { starts_on: string; ends_on: string | null }): Interval {
  return {
    startsOn: Temporal.PlainDate.from(starts_on),
    endsOn: ends_on === null ? null : Temporal.PlainDate.from(ends_on),
  };
}

function includesDate({ startsOn, endsOn }: Interval, date: CivilDate) {
  return compare(startsOn, date) <= 0 && (endsOn === null || compare(date, endsOn) <= 0);
}

function matchesSchedule(schedule: Version["schedule"], date: CivilDate) {
  switch (schedule?.type) {
    case "weekdays":
      return schedule.weekdays.includes(weekdays[date.dayOfWeek - 1]!);
    case "month_day":
      return date.day === Math.min(date.daysInMonth, schedule.day);
    case "month_last_day":
      return date.day === date.daysInMonth;
    case "daily":
    case undefined:
      return true;
  }
}

export function calendarWindow(date: CivilDate, period: Period) {
  switch (period) {
    case "day":
      return { startsOn: date, endsOn: date };
    case "week": {
      const startsOn = date.subtract({ days: date.dayOfWeek - 1 });
      return { startsOn, endsOn: startsOn.add({ days: 6 }) };
    }
    default: {
      const months = monthsPerPeriod[period];
      const month = date.month - ((date.month - 1) % months);
      const startsOn = date.with({ month, day: 1 });
      return { startsOn, endsOn: startsOn.add({ months }).subtract({ days: 1 }) };
    }
  }
}

function sameTarget(a: Version, b: Version) {
  return (
    a.target_period === b.target_period &&
    a.target === b.target &&
    a.target_level_id === b.target_level_id &&
    (a.target_period === null || a.direction === b.direction)
  );
}

function targetChanges(versions: EffectiveVersion[]) {
  const applied = [versions[0]!];
  let pending: EffectiveVersion | undefined;
  function apply(change: EffectiveVersion) {
    if (applied.at(-1)!.startsOn.equals(change.startsOn)) applied.pop();
    applied.push(change);
  }

  for (const { startsOn, version } of versions.slice(1)) {
    if (pending && compare(pending.startsOn, startsOn) <= 0) {
      apply(pending);
      pending = undefined;
    }
    if (pending && sameTarget(pending.version, version)) continue;

    const current = applied.at(-1)!.version;
    if (sameTarget(current, version)) {
      pending = undefined;
      continue;
    }
    // Removing a Target keeps it through the end of its current calendar period.
    const period = version.target_period ?? current.target_period ?? "day";
    const boundary = calendarWindow(startsOn, period);
    const change = {
      startsOn: boundary.startsOn.equals(startsOn) ? startsOn : boundary.endsOn.add({ days: 1 }),
      version,
    };
    if (change.startsOn.equals(startsOn)) {
      apply(change);
      pending = undefined;
    } else {
      pending = change;
    }
  }
  if (pending) apply(pending);
  return applied;
}

export function targetValue(version: Version, kind: Kind) {
  if (version.target === null) return null;
  return BigInt(kind === "counter" ? toThousandths(version.target) : version.target);
}

export function numericResponse(kind: Kind, value: bigint) {
  return kind === "counter" ? Number(value) / 1000 : Number(value);
}

export function meetsTarget(direction: Version["direction"], done: bigint, target: bigint) {
  return direction === "bad" ? done <= target : done >= target;
}

function entryValue(entry: Entry | null): bigint {
  switch (entry?.type) {
    case "check":
      return 1n;
    case "counter":
      return BigInt(toThousandths(entry.amount));
    case "tag":
      return entry.marks.reduce((sum, mark) => sum + BigInt(mark.count), 0n);
    default:
      return 0n;
  }
}

export class RhythmProjection {
  private readonly entries: Map<string, Entry>;
  private readonly notes: Map<string, Note>;
  private readonly versions: EffectiveVersion[];
  private readonly targets: EffectiveVersion[];
  private readonly pauses: Interval[];
  private readonly ends: Interval[];

  constructor(
    readonly rhythm: Schema<"Rhythm">,
    entries: Entry[],
    notes: Note[],
  ) {
    this.entries = new Map(entries.map((entry) => [entry.date, entry]));
    this.notes = new Map(notes.map(({ date, text }) => [date, { date, text }]));
    this.versions = rhythm.versions.map((version) => ({
      startsOn: Temporal.PlainDate.from(version.starts_on),
      version,
    }));
    this.targets = targetChanges(this.versions);
    this.pauses = rhythm.pauses.map(interval);
    this.ends = rhythm.ended_periods.map(interval);
  }

  private state(date: CivilDate): Schema<"RhythmDayState"> {
    if (this.ends.some((end) => includesDate(end, date))) return "ended";
    if (this.pauses.some((pause) => includesDate(pause, date))) return "paused";
    return "active";
  }

  targetWindow(date: CivilDate) {
    const index = this.targets.findLastIndex(({ startsOn }) => compare(startsOn, date) <= 0);
    const target = this.targets[index];
    const period = target?.version.target_period;
    if (!target || !period) return null;
    const { startsOn: nominalStart, endsOn: nominalEnd } = calendarWindow(date, period);
    const following = this.targets[index + 1];
    const startsOn = compare(target.startsOn, nominalStart) > 0 ? target.startsOn : nominalStart;
    const endsOn =
      following && compare(following.startsOn, nominalEnd) <= 0
        ? following.startsOn.subtract({ days: 1 })
        : nominalEnd;
    const partial =
      !startsOn.equals(nominalStart) ||
      !endsOn.equals(nominalEnd) ||
      [...this.pauses, ...this.ends].some(
        (interval) =>
          compare(interval.startsOn, endsOn) <= 0 &&
          (interval.endsOn === null || compare(interval.endsOn, startsOn) >= 0),
      );
    return { period, version: target.version, startsOn, endsOn, nominalStart, nominalEnd, partial };
  }

  qualifyingTotal(from: CivilDate, through: CivilDate) {
    let done = 0n;
    for (let date = from; compare(date, through) <= 0; date = date.add({ days: 1 })) {
      const entry = this.entries.get(date.toString());
      if (entry && this.state(date) === "active") done += entryValue(entry);
    }
    return done;
  }

  private dailyVerdict(version: Version, entry: Entry | null, value: bigint) {
    if (version.target_period !== "day") return null;
    if (version.target_level_id !== null) {
      if (entry?.type !== "scale") return null;
      const done = this.rhythm.values.findIndex(({ id }) => id === entry.level_id);
      const target = this.rhythm.values.findIndex(({ id }) => id === version.target_level_id);
      return meetsTarget(version.direction, BigInt(done), BigInt(target));
    }
    const target = targetValue(version, this.rhythm.kind);
    return target === null ? null : meetsTarget(version.direction, value, target);
  }

  private versionAt(date: CivilDate) {
    return this.versions.findLast(({ startsOn }) => compare(startsOn, date) <= 0);
  }

  nominallyScheduled(date: CivilDate) {
    const version = this.versionAt(date) ?? this.versions[0]!;
    return matchesSchedule(version.version.schedule, date);
  }

  day(date: CivilDate) {
    const effective = this.versionAt(date);
    if (!effective) return;
    const { version } = effective;
    const key = date.toString();
    const state = this.state(date);
    const scheduled = matchesSchedule(version.schedule, date);
    const expected = state === "active" && scheduled;
    const entry = this.entries.get(key) ?? null;
    const numericValue = entryValue(entry);
    const target = this.targets.findLast(({ startsOn }) => compare(startsOn, date) <= 0);
    return {
      date,
      version,
      state,
      scheduled,
      expected,
      entry,
      numericValue,
      dailyMet: expected && target ? this.dailyVerdict(target.version, entry, numericValue) : null,
      note: this.notes.get(key) ?? null,
    };
  }
}
