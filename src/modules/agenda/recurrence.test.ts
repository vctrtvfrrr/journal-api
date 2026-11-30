import { expect, test } from "bun:test";
import newYorkFall from "./fixtures/recurrence/new-york-fall.json";
import { expandSeries, RecurrenceUnsupported, type SeriesRule } from "./recurrence";

type Fixture = { rule: SeriesRule; window: { from: string; to: string }; expected: string[] };

// Expected starts follow RFC 5545 and the Google Calendar recurrence examples.
// google-all-day-example uses the master published in Google's Calendar concepts guide.
for (const file of new Bun.Glob("*.json").scanSync({
  cwd: `${import.meta.dir}/fixtures/recurrence`,
})) {
  const fixture: Fixture = await Bun.file(`${import.meta.dir}/fixtures/recurrence/${file}`).json();
  test(file.replace(".json", ""), () => {
    expect(expandSeries(fixture.rule, fixture.window)).toEqual(fixture.expected);
  });
}

test("weekly 09:00 America/New_York keeps 09:00 across the November DST change", () => {
  expect(expandSeries(newYorkFall.rule, newYorkFall.window)).toEqual([
    "2026-10-26T13:00:00Z",
    "2026-11-02T14:00:00Z",
  ]);
});

test.each([
  "RRULE:FREQ=MALFORMED",
  "RRULE:FREQ=WEEKLY;UNKNOWN=1",
  "RRULE:FREQ=DAILY;COUNT=0",
  "RDATE;VALUE=PERIOD:20260605T090000Z/PT2H",
  "X-UNKNOWN:20260605T090000Z",
])("unsupported recurrence line %s throws RecurrenceUnsupported", (line) => {
  const rule = { ...newYorkFall.rule, recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2", line] };
  expect(() => expandSeries(rule, newYorkFall.window)).toThrow(RecurrenceUnsupported);
});
