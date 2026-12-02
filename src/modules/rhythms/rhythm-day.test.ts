import { expect, test } from "bun:test";
import { withPooledServer, withServer } from "../../../test/api";
import type { ContractClient } from "../../../test/contract";
import type { Schema } from "../../http/json";

const dayPath = "/rhythm-days/{date}";
const date = "2026-12-03";

async function readDay(api: ContractClient, date: string) {
  const response = await api.GET(dayPath, { params: { path: { date } } });
  expect(response.response.status).toBe(200);
  return response.data!;
}

test("reads future Civil Dates using today from the current City Timeline hour", () =>
  withServer(async ({ api, clock, openMeteo }) => {
    clock.set("2026-12-03T00:30:00Z");
    const rhythm = await api.POST("/rhythms", {
      body: { name: "Walk", kind: "check", starts_on: date },
    });
    openMeteo.respondWith(() =>
      Response.json({
        results: [
          {
            id: 5128581,
            name: "New York",
            country_code: "US",
            latitude: 40.71,
            longitude: -74.01,
            timezone: "America/New_York",
          },
        ],
      }),
    );
    const { data: cities } = await api.GET("/weather/cities", {
      params: { query: { q: "New York" } },
    });
    const correction = await api.POST("/weather/city-corrections", {
      body: {
        city_id: cities![0]!.id,
        start: "2026-12-02T23:00:00Z",
        end: "2026-12-03T01:00:00Z",
      },
    });
    expect(correction.response.status).toBe(200);

    expect(await readDay(api, "2026-12-02")).toEqual({
      date: "2026-12-02",
      today: "2026-12-02",
      items: [],
      others: [],
    });
    const future = await readDay(api, date);
    expect(future).toMatchObject({
      date,
      today: "2026-12-02",
      items: [{ id: rhythm.data!.id, state: "active", entry: null, note: null, progress: null }],
      others: [],
    });

    clock.set("2026-12-03T01:30:00Z");
    expect((await readDay(api, date)).today).toBe(date);
  }));

async function createRhythm(api: ContractClient, body: Schema<"RhythmInput">) {
  const response = await api.POST("/rhythms", { body });
  expect(response.response.status).toBe(201);
  return response.data!;
}

test("scheduled dates include month-end fallback and controls remain available off schedule", () =>
  withServer(async ({ api }) => {
    const rhythm = await createRhythm(api, {
      name: "Water",
      kind: "counter",
      starts_on: "2026-01-01",
      counter_unit: { singular: "liter", plural: "liters" },
      version: { schedule: { type: "month_day", day: 31 }, step: 0.25 },
    });
    const candidate = await readDay(api, "2026-02-27");
    expect(candidate.items).toEqual([]);
    expect(candidate.others).toMatchObject([
      {
        id: rhythm.id,
        state: "active",
        version: { step: 0.25 },
        counter_unit: rhythm.counter_unit,
      },
    ]);
    const scheduled = await readDay(api, "2026-02-28");
    expect(scheduled.others).toEqual([]);
    expect(scheduled.items).toMatchObject([{ id: rhythm.id }]);
  }));

test("End takes precedence over Pause and a Rhythm Note alone keeps a Rhythm visible", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-31T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-11-30",
    });
    const params = { path: { id } };
    expect(
      (
        await api.POST("/rhythms/{id}/pauses", {
          params,
          body: { starts_on: "2026-12-10", ends_on: "2026-12-20" },
        })
      ).response.status,
    ).toBe(201);
    expect(
      (await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-01" } })).response
        .status,
    ).toBe(200);
    expect(
      (await api.POST("/rhythms/{id}/reactivation", { params, body: { on: "2026-12-15" } }))
        .response.status,
    ).toBe(200);
    const note = { date: "2026-12-14", text: "Rested my knee" };
    expect(
      (
        await api.PUT("/rhythms/{id}/notes/{date}", {
          params: { path: { id, date: note.date } },
          body: { text: note.text },
        })
      ).response.status,
    ).toBe(200);

    expect(await readDay(api, "2026-12-13")).toMatchObject({
      items: [],
      others: [{ id, state: "ended", note: null }],
    });
    expect(await readDay(api, "2026-12-14")).toMatchObject({
      items: [{ id, state: "ended", entry: null, note }],
      others: [],
    });
    for (const day of ["2026-12-15", "2026-12-20"]) {
      expect(await readDay(api, day)).toMatchObject({
        items: [],
        others: [{ id, state: "paused", note: null }],
      });
    }
    expect(await readDay(api, "2026-12-21")).toMatchObject({
      items: [{ id, state: "active" }],
      others: [],
    });
  }));

test("daily ceilings compare an empty control as zero without manufacturing a Rhythm Entry", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const check = await createRhythm(api, {
      name: "Skip dessert",
      kind: "check",
      starts_on: date,
      version: { direction: "bad", target: 0, target_period: "day" },
    });
    const counter = await createRhythm(api, {
      name: "Coffee",
      kind: "counter",
      starts_on: date,
      counter_unit: { singular: "cup" },
      version: { direction: "bad", target: 2, target_period: "day" },
    });
    const values = (await readDay(api, date)).items;
    for (const id of [check.id, counter.id]) {
      expect(values.find((item) => item.id === id)).toMatchObject({
        entry: null,
        daily_met: true,
        progress: null,
      });
    }

    const recorded = await api.PUT("/rhythms/{id}/entries/{date}", {
      params: { path: { id: check.id, date } },
      body: { type: "check" },
    });
    expect(recorded.response.status).toBe(200);
    expect((await readDay(api, date)).items.find((item) => item.id === check.id)).toMatchObject({
      entry: { type: "check", date },
      daily_met: false,
    });
  }));

test("Scale compares ordered levels and leaves unrecorded days without a verdict", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-06T12:00:00Z");
    const { id, values } = await createRhythm(api, {
      name: "Energy",
      kind: "scale",
      starts_on: "2026-11-30",
      values: ["Low", "Medium", "High"],
      version: { target_level_position: 2, target_period: "day" },
    });
    for (const [day, level_id, met] of [
      ["2026-11-30", values[0]!.id, false],
      ["2026-12-01", values[1]!.id, true],
      ["2026-12-02", values[2]!.id, true],
    ] as const) {
      const put = await api.PUT("/rhythms/{id}/entries/{date}", {
        params: { path: { id, date: day } },
        body: { type: "scale", level_id },
      });
      expect(put.response.status).toBe(200);
      expect((await readDay(api, day)).items[0]).toMatchObject({
        entry: { level_id },
        daily_met: met,
      });
    }
    for (const day of [date, "2026-12-04", "2026-12-05", "2026-12-06"]) {
      expect((await readDay(api, day)).items[0]).toMatchObject({
        entry: null,
        daily_met: null,
      });
    }
  }));

async function putVersion(
  api: ContractClient,
  id: string,
  starts_on: string,
  body: Schema<"RhythmVersionInput">,
) {
  const response = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
    params: { path: { id, starts_on } },
    body,
  });
  expect(response.response.status).toBe(200);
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

test("a weekly Target survives midweek removal and an already met minimum moves to others", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-06T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-11-30",
      version: { target: 2, target_period: "week" },
    });
    await putVersion(api, id, "2026-12-02", {});
    await record(api, id, "2026-11-30");
    await record(api, id, "2026-12-01");
    expect(await readDay(api, date)).toMatchObject({
      items: [],
      others: [
        {
          id,
          version: { starts_on: "2026-12-02", target: null },
          progress: {
            period: "week",
            starts_on: "2026-11-30",
            ends_on: "2026-12-06",
            done: 2,
            target: 2,
            met: true,
          },
        },
      ],
    });
    expect(await readDay(api, "2026-12-07")).toMatchObject({
      items: [{ id, progress: null }],
      others: [],
    });
  }));

test("pending Target changes switch at the new period's first calendar boundary", () =>
  withServer(async ({ api }) => {
    const { id } = await createRhythm(api, {
      name: "Hydration",
      kind: "counter",
      starts_on: "2026-11-30",
      counter_unit: { singular: "cup" },
      version: { target: 4, target_period: "week" },
    });
    await putVersion(api, id, "2026-12-01", { target: 30, target_period: "quarter" });
    await putVersion(api, id, "2026-12-02", { target: 15, target_period: "month" });
    await putVersion(api, id, "2026-12-03", { target: 20, target_period: "month" });
    await putVersion(api, id, "2027-01-01", { target: 20, target_period: "month", step: 0.5 });
    await putVersion(api, id, "2027-01-06", { target: 5, target_period: "week", step: 0.5 });

    for (const [day, period, ends_on, target] of [
      ["2026-12-03", "week", "2026-12-06", 4],
      ["2026-12-31", "week", "2027-01-03", null],
      ["2027-01-01", "month", "2027-01-31", null],
      ["2027-01-10", "month", "2027-01-31", null],
      ["2027-01-11", "week", "2027-01-17", 5],
    ] as const) {
      expect((await readDay(api, day)).items[0]).toMatchObject({
        id,
        progress: { period, ends_on, target, done: 0, met: target === null ? null : false },
      });
    }
  }));

test("starting in the middle of a week keeps its nominal dates and shows only realized practice", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Practice",
      kind: "check",
      starts_on: "2026-12-02",
      version: { target: 1, target_period: "week" },
    });
    await record(api, id, "2026-12-02");
    expect((await readDay(api, date)).items[0]).toMatchObject({
      id,
      progress: {
        period: "week",
        starts_on: "2026-11-30",
        ends_on: "2026-12-06",
        done: 1,
        target: null,
        met: null,
      },
    });
  }));

test("weekly ceilings compare Check zero and exact Counter thousandths", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const check = await createRhythm(api, {
      name: "Skip dessert",
      kind: "check",
      starts_on: "2026-11-30",
      version: { direction: "bad", target: 0, target_period: "week" },
    });
    const counter = await createRhythm(api, {
      name: "Salt",
      kind: "counter",
      starts_on: "2026-11-30",
      counter_unit: { singular: "gram" },
      version: { direction: "bad", target: 0.3, target_period: "week" },
    });
    expect((await readDay(api, date)).items.find((item) => item.id === check.id)).toMatchObject({
      progress: { done: 0, target: 0, met: true },
    });
    await record(api, check.id, "2026-12-01");
    await record(api, counter.id, "2026-12-01", { type: "counter", amount: 0.1 });
    await record(api, counter.id, "2026-12-02", { type: "counter", amount: 0.2 });
    const { items } = await readDay(api, date);
    expect(items.find((item) => item.id === check.id)?.progress).toMatchObject({
      done: 1,
      target: 0,
      met: false,
    });
    expect(items.find((item) => item.id === counter.id)?.progress).toMatchObject({
      done: 0.3,
      target: 0.3,
      met: true,
    });
  }));

test("weekly progress counts active off-schedule practice and excludes Rhythm Entries during Pause and End", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-06T12:00:00Z");
    const { id } = await createRhythm(api, {
      name: "Walk",
      kind: "check",
      starts_on: "2026-11-30",
      version: {
        target: 2,
        target_period: "week",
        schedule: { type: "weekdays", weekdays: ["monday"] },
      },
    });
    const params = { path: { id } };
    expect(
      (
        await api.POST("/rhythms/{id}/pauses", {
          params,
          body: { starts_on: "2026-12-02", ends_on: "2026-12-03" },
        })
      ).response.status,
    ).toBe(201);
    expect(
      (await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-04" } })).response
        .status,
    ).toBe(200);
    await record(api, id, "2026-12-01");
    await record(api, id, "2026-12-02");
    await record(api, id, "2026-12-04");
    for (const [day, state] of [
      ["2026-12-01", "active"],
      ["2026-12-02", "paused"],
      ["2026-12-04", "ended"],
    ] as const) {
      expect((await readDay(api, day)).items[0]).toMatchObject({
        id,
        state,
        entry: { type: "check" },
        progress: { done: 1, target: null, met: null },
      });
    }
  }));

test("the last representable ISO week shows only realized Daily progress", () =>
  withServer(async ({ api, clock }) => {
    clock.set("9999-12-31T12:00:00Z");
    const { response, data: rhythm } = await api.POST("/rhythms", {
      body: {
        name: "Walk",
        kind: "check",
        starts_on: "9999-12-01",
        version: { target: 7, target_period: "week" },
      },
    });
    expect(response.status).toBe(201);
    const date = "9999-12-31";
    const entry = await api.PUT("/rhythms/{id}/entries/{date}", {
      params: { path: { id: rhythm!.id, date } },
      body: { type: "check" },
    });
    expect(entry.response.status).toBe(200);

    const day = await readDay(api, date);
    expect(day.items.find((item) => item.id === rhythm!.id)?.progress).toEqual({
      period: "week",
      starts_on: "9999-12-27",
      ends_on: date,
      done: 1,
      target: null,
      met: null,
    });
  }));

test("reads Tag Marks and their Rhythm Entry from the same database snapshot", () =>
  withPooledServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const rhythm = await createRhythm(api, {
      name: "Read",
      kind: "tag",
      starts_on: "2026-11-30",
      values: ["Book", "Article"],
      version: { target: 3, target_period: "week" },
    });
    const id = rhythm.id;
    const marks = [
      { value_id: rhythm.values[0]!.id, count: 2 },
      { value_id: rhythm.values[1]!.id, count: 2 },
    ];
    for (let attempt = 0; attempt < 4; attempt++) {
      await record(api, id, "2026-12-01", { type: "tag", marks });
      const [beforeOrAfter, deleted] = await Promise.all([
        readDay(api, "2026-12-01"),
        api.DELETE("/rhythms/{id}/entries/{date}", {
          params: { path: { id, date: "2026-12-01" } },
        }),
      ]);
      expect(deleted.response.status).toBe(204);
      const item = beforeOrAfter.items.find((item) => item.id === id)!;
      if (item.entry === null) {
        expect(item.progress).toMatchObject({ done: 0, met: false });
      } else {
        expect(item.entry).toMatchObject({ type: "tag", marks: expect.arrayContaining(marks) });
        expect(item.progress).toMatchObject({ done: 4, met: true });
      }
    }
  }));

test("reads reject invalid Civil Dates and require a Device", () =>
  withServer(async ({ api, clientFor }) => {
    expect(
      (await api.GET(dayPath, { params: { path: { date: "2026-02-30" } } })).response.status,
    ).toBe(400);
    expect((await clientFor().GET(dayPath, { params: { path: { date } } })).response.status).toBe(
      401,
    );
  }));

test("Rhythm Day returns the contract's 500 on database failure", () =>
  withServer(async ({ api, sql }) => {
    await sql`ALTER TABLE rhythms RENAME TO unavailable_rhythms`;

    expect((await api.GET(dayPath, { params: { path: { date } } })).response.status).toBe(500);
  }));
