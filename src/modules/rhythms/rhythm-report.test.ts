import { expect, test } from "bun:test";
import { contractVersion, withServer } from "../../../test/api";
import { type ContractClient, expectContractResponse } from "../../../test/contract";
import type { Schema } from "../../http/json";

const reportPath = "/rhythms/{id}/report";

async function readReport(
  api: ContractClient,
  id: string,
  from: string,
  to: string,
  granularity: Schema<"RhythmTargetPeriod"> = "month",
) {
  const response = await api.GET(reportPath, {
    params: { path: { id }, query: { from, to, granularity } },
  });
  expect(response.response.status).toBe(200);
  return response.data!;
}

async function createRhythm(api: ContractClient, body: Schema<"RhythmInput">) {
  const response = await api.POST("/rhythms", { body });
  expect(response.response.status).toBe(201);
  return response.data!;
}

async function record(
  api: ContractClient,
  id: string,
  date: string,
  body: Schema<"RhythmEntryInput"> = { type: "check" },
) {
  const response = await api.PUT("/rhythms/{id}/entries/{date}", {
    params: { path: { id, date } },
    body,
  });
  expect(response.response.status).toBe(200);
}

test("reports expected dates for a schedule alone and excludes Rhythm Entries outside the range", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-31T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-11-30",
      version: { schedule: { type: "weekdays", weekdays: ["tuesday", "wednesday", "saturday"] } },
    });
    await record(api, id, "2026-11-30");
    await record(api, id, "2026-12-01");
    const report = await readReport(api, id, "2026-12-01", "2026-12-31");
    expect(report.rhythm.id).toBe(id);
    expect(report.days).toHaveLength(31);
    expect(report.days[0]).toEqual({
      date: "2026-12-01",
      state: "expected",
      entry: { date: "2026-12-01", type: "check" },
      note: null,
      daily_met: null,
    });
    expect(report.days[2]?.state).toBe("off_schedule");
    expect(report.buckets).toEqual([
      {
        starts_on: "2026-12-01",
        ends_on: "2026-12-31",
        active_days: 31,
        expected_days: 14,
        totals: { kind: "check", practiced_days: 1 },
        evaluation: null,
        subperiods: [],
      },
    ]);
  }));

test("adds unrounded weekly Check shares before rounding each monthly bucket", () =>
  withServer(async ({ api }) => {
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-01-01",
      version: { target: 3, target_period: "week" },
    });
    for (const [from, to, threshold, parts] of [
      ["2026-12-01", "2026-12-31", 13, [3, 3, 3, 3, 2]],
      ["2027-02-01", "2027-02-28", 12, [3, 3, 3, 3]],
    ] as const) {
      const { buckets } = await readReport(api, id, from, to);
      expect(buckets[0]?.evaluation).toEqual({ direction: "good", done: 0, threshold, met: false });
      expect(buckets[0]?.subperiods.map((part) => part.evaluation.threshold)).toEqual([...parts]);
    }
  }));

test("a monthly Counter bucket preserves separate weekly minimum and maximum verdicts", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2027-02-28T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Run",
      kind: "counter",
      starts_on: "2027-02-01",
      counter_unit: { singular: "mile", plural: "miles" },
      version: { target: 10, target_period: "week" },
    });
    const changed = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: "2027-02-10" } },
      body: { direction: "bad", target: 5, target_period: "week" },
    });
    expect(changed.response.status).toBe(200);
    for (const [date, amount] of [
      ["2027-02-01", 10],
      ["2027-02-08", 9],
      ["2027-02-15", 5],
      ["2027-02-22", 6],
    ] as const) {
      await record(api, id, date, { type: "counter", amount });
    }
    const { buckets } = await readReport(api, id, "2027-02-01", "2027-02-28");
    expect(buckets).toHaveLength(1);
    expect(buckets[0]).toMatchObject({
      starts_on: "2027-02-01",
      ends_on: "2027-02-28",
      active_days: 28,
      expected_days: 28,
      totals: { kind: "counter", total: 30, average: 1.071 },
      evaluation: null,
      subperiods: [
        {
          starts_on: "2027-02-01",
          ends_on: "2027-02-07",
          evaluation: { direction: "good", done: 10, threshold: 10, met: true },
        },
        {
          starts_on: "2027-02-08",
          ends_on: "2027-02-14",
          evaluation: { direction: "good", done: 9, threshold: 10, met: false },
        },
        {
          starts_on: "2027-02-15",
          ends_on: "2027-02-21",
          evaluation: { direction: "bad", done: 5, threshold: 5, met: true },
        },
        {
          starts_on: "2027-02-22",
          ends_on: "2027-02-28",
          evaluation: { direction: "bad", done: 6, threshold: 5, met: false },
        },
      ],
    });
  }));

test("Counter totals retain paused and ended practice while the average and Target use active dates", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-10T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Water",
      kind: "counter",
      starts_on: "2026-12-01",
      counter_unit: { singular: "liter" },
      version: {
        target: 0.003,
        target_period: "week",
        schedule: { type: "weekdays", weekdays: ["tuesday", "wednesday"] },
      },
    });
    const params = { path: { id } };
    const version = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: "2026-12-02" } },
      body: {
        target: 0.003,
        target_period: "week",
        schedule: { type: "weekdays", weekdays: ["thursday", "friday"] },
      },
    });
    expect(version.response.status).toBe(200);
    const pause = await api.POST("/rhythms/{id}/pauses", {
      params,
      body: { starts_on: "2026-12-03", ends_on: "2026-12-05" },
    });
    expect(pause.response.status).toBe(201);
    const end = await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-04" } });
    expect(end.response.status).toBe(200);

    for (const [date, amount] of [
      ["2026-12-02", 0.001],
      ["2026-12-03", 2.001],
      ["2026-12-04", 3.001],
    ] as const) {
      await record(api, id, date, { type: "counter", amount });
    }
    const note = { date: "2026-12-04", text: "Drank more during my break" };
    expect(
      (
        await api.PUT("/rhythms/{id}/notes/{date}", {
          params: { path: { id, date: note.date } },
          body: { text: note.text },
        })
      ).response.status,
    ).toBe(200);
    const { days, buckets } = await readReport(api, id, "2026-11-30", "2026-12-10", "week");
    expect(days.slice(0, 5)).toMatchObject([
      { date: "2026-11-30", state: "out_of_effect", entry: null },
      { date: "2026-12-01", state: "expected", entry: null },
      { date: "2026-12-02", state: "off_schedule", entry: { type: "counter", amount: 0.001 } },
      { date: "2026-12-03", state: "paused", entry: { type: "counter", amount: 2.001 } },
      {
        date: "2026-12-04",
        state: "out_of_effect",
        entry: { type: "counter", amount: 3.001 },
        note,
      },
    ]);

    const evaluation: Schema<"RhythmReportEvaluation"> = {
      direction: "good",
      done: 0.001,
      threshold: 0.001,
      met: true,
    };
    expect(buckets).toEqual([
      {
        starts_on: "2026-11-30",
        ends_on: "2026-12-06",
        active_days: 2,
        expected_days: 1,
        totals: { kind: "counter", total: 5.003, average: 0.001 },
        evaluation,
        subperiods: [
          {
            starts_on: "2026-12-01",
            ends_on: "2026-12-06",
            period: "week",
            eligible_days: 1,
            nominal_days: 3,
            evaluation,
          },
        ],
      },
      {
        starts_on: "2026-12-07",
        ends_on: "2026-12-10",
        active_days: 0,
        expected_days: 0,
        totals: { kind: "counter", total: 0, average: null },
        evaluation: null,
        subperiods: [],
      },
    ]);
  }));

test("prorates a scheduled Check against dates before the Rhythm starts and rounds a half tie up", () =>
  withServer(async ({ api }) => {
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-12-02",
      version: {
        target: 3,
        target_period: "week",
        schedule: { type: "weekdays", weekdays: ["tuesday", "wednesday"] },
      },
    });
    const { buckets } = await readReport(api, id, "2026-12-02", "2026-12-02", "day");
    expect(buckets[0]?.subperiods).toEqual([
      {
        starts_on: "2026-12-02",
        ends_on: "2026-12-02",
        period: "week",
        eligible_days: 1,
        nominal_days: 2,
        evaluation: { direction: "good", done: 0, threshold: 2, met: false },
      },
    ]);
  }));

test("counts off-schedule practice toward the combined Direction even when its own fragment is neutral", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const schedule: Schema<"RhythmSchedule"> = { type: "weekdays", weekdays: ["tuesday"] };
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-12-01",
      version: { target: 1, target_period: "day", schedule },
    });
    const change = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: "2026-12-03" } },
      body: {
        direction: "bad",
        target: 0,
        target_period: "day",
        schedule,
      },
    });
    expect(change.response.status).toBe(200);
    await record(api, id, "2026-12-02");
    await record(api, id, "2026-12-03");
    const { buckets, days } = await readReport(api, id, "2026-12-01", "2026-12-03");
    expect(days.map(({ daily_met }) => daily_met)).toEqual([false, null, null]);
    expect(buckets[0]?.evaluation).toEqual({ direction: "good", done: 1, threshold: 1, met: true });
    expect(buckets[0]?.subperiods).toEqual([
      {
        starts_on: "2026-12-01",
        ends_on: "2026-12-01",
        period: "day",
        eligible_days: 1,
        nominal_days: 1,
        evaluation: { direction: "good", done: 0, threshold: 1, met: false },
      },
    ]);
  }));

test("Scale reports the ordered distribution and daily comparison, including an expected date without a Rhythm Entry", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-04T12:00:00Z");
    const { id, values } = await createRhythm(api, {
      name: "Energy",
      kind: "scale",
      starts_on: "2026-12-01",
      values: ["Low", "Normal", "High"],
      version: { target_level_position: 2, target_period: "day" },
    });
    await record(api, id, "2026-12-01", { type: "scale", level_id: values[0]!.id });
    await record(api, id, "2026-12-03", { type: "scale", level_id: values[2]!.id });
    const { buckets, days } = await readReport(api, id, "2026-12-01", "2026-12-03");
    expect(days).toMatchObject([
      { state: "expected", daily_met: false, entry: { level_id: values[0]!.id } },
      { state: "expected", daily_met: null, entry: null },
      { state: "expected", daily_met: true, entry: { level_id: values[2]!.id } },
    ]);
    expect(buckets[0]).toMatchObject({
      expected_days: 3,
      evaluation: null,
      subperiods: [],
      totals: {
        kind: "scale",
        levels: [
          { level_id: values[0]!.id, count: 1 },
          { level_id: values[1]!.id, count: 0 },
          { level_id: values[2]!.id, count: 1 },
        ],
        met_days: 1,
      },
    });
  }));

test("Tag reports repeated Marks in catalog order and uses a minimum", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { id, values } = await createRhythm(api, {
      name: "Read",
      kind: "tag",
      starts_on: "2026-12-01",
      values: ["Essay", "Novel", "Poem"],
      version: { target: 7, target_period: "week" },
    });
    await record(api, id, "2026-12-01", {
      type: "tag",
      marks: [
        { value_id: values[2]!.id, count: 1 },
        { value_id: values[0]!.id, count: 3 },
      ],
    });
    await record(api, id, "2026-12-02", {
      type: "tag",
      marks: [{ value_id: values[0]!.id, count: 2 }],
    });
    const { buckets } = await readReport(api, id, "2026-12-01", "2026-12-02");
    expect(buckets[0]).toMatchObject({
      evaluation: { direction: "good", done: 6, threshold: 2, met: true },
      totals: {
        kind: "tag",
        total: 6,
        marked_days: 2,
        values: [
          { value_id: values[0]!.id, count: 5 },
          { value_id: values[1]!.id, count: 0 },
          { value_id: values[2]!.id, count: 1 },
        ],
      },
    });
  }));

test("reports clip buckets at the request and align to the calendar across a year boundary", () =>
  withServer(async ({ api }) => {
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-01-01",
    });
    const from = "2026-12-31";
    const to = "2027-01-02";
    for (const [granularity, ranges] of [
      [
        "day",
        [
          [from, from],
          ["2027-01-01", "2027-01-01"],
          [to, to],
        ],
      ],
      ["week", [[from, to]]],
      [
        "month",
        [
          [from, from],
          ["2027-01-01", to],
        ],
      ],
      [
        "quarter",
        [
          [from, from],
          ["2027-01-01", to],
        ],
      ],
      [
        "semester",
        [
          [from, from],
          ["2027-01-01", to],
        ],
      ],
      [
        "year",
        [
          [from, from],
          ["2027-01-01", to],
        ],
      ],
    ] as const) {
      const report = await readReport(api, id, from, to, granularity);
      expect(report).toMatchObject({ from, to, granularity });
      expect(report.buckets.map(({ starts_on, ends_on }) => [starts_on, ends_on])).toEqual(
        ranges.map((range) => [...range]),
      );
    }
  }));

test("a report requires valid dates and granularity, an existing Rhythm, and a Device", () =>
  withServer(async ({ api, clientFor, login, url }) => {
    const id = Bun.randomUUIDv7();
    const query = { from: "2026-12-01", to: "2026-12-31", granularity: "month" } as const;
    const params = { path: { id }, query };
    for (const invalid of [
      { path: { id: "invalid" }, query },
      { ...params, query: { ...query, from: "2026-02-30" } },
      { ...params, query: { ...query, from: "2027-01-01" } },
    ]) {
      expect((await api.GET(reportPath, { params: invalid })).response.status).toBe(400);
    }
    const { token } = await login();
    for (const suffix of ["", "&granularity=yearly"]) {
      const response = await fetch(
        url(`/rhythms/${id}/report?from=${query.from}&to=${query.to}${suffix}`),
        {
          headers: { ...contractVersion, authorization: `Bearer ${token}` },
        },
      );
      expect(response.status).toBe(400);
      await expectContractResponse("GET", reportPath, response);
    }
    expect((await api.GET(reportPath, { params })).response.status).toBe(404);
    expect((await clientFor().GET(reportPath, { params })).response.status).toBe(401);
  }));

test("the report returns the contract's 500 on database failure", () =>
  withServer(async ({ api, sql }) => {
    await sql`ALTER TABLE rhythms RENAME TO unavailable_rhythms`;

    const params = {
      path: { id: Bun.randomUUIDv7() },
      query: { from: "2026-12-01", to: "2026-12-31", granularity: "month" as const },
    };
    expect((await api.GET(reportPath, { params })).response.status).toBe(500);
  }));

test("report subperiods clip a Target Period change while keeping each original calendar denominator", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-01-14T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-01-01",
      version: { target: 31, target_period: "month" },
    });
    const change = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: "2026-01-07" } },
      body: { target: 7, target_period: "week" },
    });
    expect(change.response.status).toBe(200);
    await record(api, id, "2026-01-07");
    await record(api, id, "2026-01-14");

    const { buckets } = await readReport(api, id, "2026-01-08", "2026-01-14");
    expect(buckets[0]).toMatchObject({
      totals: { kind: "check", practiced_days: 1 },
      evaluation: { direction: "good", done: 1, threshold: 7, met: false },
      subperiods: [
        {
          starts_on: "2026-01-08",
          ends_on: "2026-01-11",
          period: "month",
          eligible_days: 4,
          nominal_days: 31,
          evaluation: { direction: "good", done: 0, threshold: 4, met: false },
        },
        {
          starts_on: "2026-01-12",
          ends_on: "2026-01-14",
          period: "week",
          eligible_days: 3,
          nominal_days: 7,
          evaluation: { direction: "good", done: 1, threshold: 3, met: false },
        },
      ],
    });
  }));

test("the last representable ISO week keeps all seven nominal days in Reports", () =>
  withServer(async ({ api }) => {
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "9999-12-01",
      version: { target: 7, target_period: "week" },
    });
    const report = await readReport(api, id, "9999-12-27", "9999-12-31", "week");
    expect(report.buckets[0]?.subperiods[0]).toMatchObject({
      starts_on: "9999-12-27",
      ends_on: "9999-12-31",
      eligible_days: 5,
      nominal_days: 7,
      evaluation: { threshold: 5 },
    });
  }));
