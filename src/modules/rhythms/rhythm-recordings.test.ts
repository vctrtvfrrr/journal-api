import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { contractVersion, errorPointers, withPooledServer, withServer } from "../../../test/api";
import { contractClient, expectContractResponse } from "../../../test/contract";
import { masterPasswordHash } from "../../config";
import type { Schema } from "../../http/json";
import { serve } from "../../server";

const date = "2026-12-03";
const entryPath = "/rhythms/{id}/entries/{date}";

test("a script and browser replace and clear the same Counter Entry", () =>
  withServer(async ({ api, clock, cookieClientFor, loginWithCookie }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: {
        name: "Water",
        kind: "counter",
        starts_on: date,
        counter_unit: { singular: "liter", plural: "liters" },
      },
    });
    const params = { path: { id: rhythm!.id, date } };
    const browser = cookieClientFor((await loginWithCookie()).token);
    const currentEntry = async () => {
      const { data, response } = await api.GET("/rhythm-days/{date}", {
        params: { path: { date } },
      });
      expect(response.status).toBe(200);
      return data!.items.find(({ id }) => id === rhythm!.id)!.entry;
    };

    const three = { type: "counter", amount: 3 } as const;
    const two = { type: "counter", amount: 2 } as const;
    expect((await api.PUT(entryPath, { params, body: three })).data).toEqual({ date, ...three });
    expect(await currentEntry()).toEqual({ date, ...three });
    expect((await browser.PUT(entryPath, { params, body: two })).data).toEqual({ date, ...two });
    expect(await currentEntry()).toEqual({ date, ...two });
    expect((await api.PUT(entryPath, { params, body: three })).data).toEqual({ date, ...three });
    expect(await currentEntry()).toEqual({ date, ...three });
    expect((await api.PUT(entryPath, { params, body: three })).data).toEqual({ date, ...three });
    expect((await api.DELETE(entryPath, { params })).response.status).toBe(204);
    expect(await currentEntry()).toBeNull();
    expect((await browser.DELETE(entryPath, { params })).response.status).toBe(404);
  }));

const notePath = "/rhythms/{id}/notes/{date}";
const check = { type: "check" } as const;
const note = { text: "Walked with a sore knee" };

test("a Rhythm Note can be replaced independently of its Entry", () =>
  withServer(async ({ api, clock, cookieClientFor, loginWithCookie }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: { name: "Walk", kind: "check", starts_on: date },
    });
    const params = { path: { id: rhythm!.id, date } };
    const browser = cookieClientFor((await loginWithCookie()).token);
    expect(
      (await browser.PUT(notePath, { params, body: { text: "  Sore knee today  " } })).data,
    ).toEqual({ date, text: "Sore knee today" });
    expect((await api.DELETE(entryPath, { params })).response.status).toBe(404);
    expect((await api.PUT(notePath, { params, body: note })).data).toEqual({ date, ...note });
    expect((await api.PUT(entryPath, { params, body: check })).data).toEqual({ date, ...check });
    expect((await api.DELETE(entryPath, { params })).response.status).toBe(204);
    expect((await browser.DELETE(notePath, { params })).response.status).toBe(204);
    expect((await api.DELETE(notePath, { params })).response.status).toBe(404);
  }));

test("recording writes use the City Timeline at the current hour and fall back to UTC in a gap", () =>
  withServer(async ({ api, clock, openMeteo }) => {
    clock.set("2026-12-03T00:30:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: { name: "Walk", kind: "check", starts_on: "2026-12-02" },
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

    for (const [day, status] of [
      ["2026-12-01", 422],
      [date, 400],
    ] as const) {
      const params = { path: { id: rhythm!.id, date: day } };
      expect((await api.PUT(entryPath, { params, body: check })).response.status).toBe(status);
      expect((await api.PUT(notePath, { params, body: note })).response.status).toBe(status);
      expect((await api.DELETE(entryPath, { params })).response.status).toBe(status);
      expect((await api.DELETE(notePath, { params })).response.status).toBe(status);
    }

    const local = { path: { id: rhythm!.id, date: "2026-12-02" } };
    expect((await api.PUT(entryPath, { params: local, body: check })).response.status).toBe(200);
    expect((await api.PUT(notePath, { params: local, body: note })).response.status).toBe(200);

    clock.set("2026-12-03T01:30:00Z");
    const utc = { path: { id: rhythm!.id, date } };
    expect((await api.PUT(entryPath, { params: utc, body: check })).response.status).toBe(200);
    expect((await api.PUT(notePath, { params: utc, body: note })).response.status).toBe(200);
  }));

test("Entries and Notes can be recorded during a Pause or End", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: { name: "Walk", kind: "check", starts_on: "2026-12-01" },
    });
    const id = rhythm!.id;
    const params = { path: { id } };
    const pause = await api.POST("/rhythms/{id}/pauses", {
      params,
      body: { starts_on: "2026-12-02", ends_on: "2026-12-02" },
    });
    const end = await api.POST("/rhythms/{id}/end", { params, body: { starts_on: date } });
    expect(pause.response.status).toBe(201);
    expect(end.response.status).toBe(200);

    for (const day of ["2026-12-02", date]) {
      const params = { path: { id, date: day } };
      expect((await api.PUT(entryPath, { params, body: check })).response.status).toBe(200);
      expect((await api.PUT(notePath, { params, body: note })).response.status).toBe(200);
    }
  }));

test("replacing a Tag Entry replaces all of its Marks and frees unused values", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: { name: "Reading", kind: "tag", starts_on: date, values: ["Book", "Article"] },
    });
    const [book, article] = rhythm!.values;
    const rhythmParams = { path: { id: rhythm!.id } };
    const params = { path: { id: rhythm!.id, date } };
    const marks = [
      { value_id: book!.id, count: 3 },
      { value_id: article!.id, count: 1 },
    ];
    const initial = await api.PUT(entryPath, { params, body: { type: "tag", marks } });
    expect(initial.data).toEqual({ date, type: "tag", marks });
    expect(
      (await api.PATCH("/rhythms/{id}", { params: rhythmParams, body: { values: [book!] } }))
        .response.status,
    ).toBe(409);

    const replacement = [{ value_id: book!.id, count: 2 }];
    const latest = await api.PUT(entryPath, {
      params,
      body: { type: "tag", marks: replacement },
    });
    expect(latest.data).toEqual({ date, type: "tag", marks: replacement });
    expect(
      (await api.PATCH("/rhythms/{id}", { params: rhythmParams, body: { values: [book!] } }))
        .response.status,
    ).toBe(200);
    expect((await api.DELETE(entryPath, { params })).response.status).toBe(204);
    expect((await api.DELETE("/rhythms/{id}", { params: rhythmParams })).response.status).toBe(204);
  }));

test("validates Entry shapes separately from Kind and catalog membership", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: { name: "Reading", kind: "tag", starts_on: date, values: ["Book"] },
    });
    const params = { path: { id: rhythm!.id, date } };
    const value_id = rhythm!.values[0]!.id;
    const incompatible = await api.PUT(entryPath, { params, body: check });
    expect(incompatible.response.status).toBe(422);

    const missingValue = await api.PUT(entryPath, {
      params,
      body: { type: "tag", marks: [{ value_id: Bun.randomUUIDv7(), count: 1 }] },
    });
    expect(missingValue.response.status).toBe(422);
    expect(errorPointers(missingValue.error)).toEqual(["#/marks/0/value_id"]);

    const duplicates = await api.PUT(entryPath, {
      params,
      body: {
        type: "tag",
        marks: [
          { value_id, count: 1 },
          { value_id: value_id.toUpperCase(), count: 2 },
        ],
      },
    });
    expect(duplicates.response.status).toBe(400);
    expect(errorPointers(duplicates.error)).toEqual(["#/marks/1/value_id"]);
    const invalidBodies: Schema<"RhythmEntryInput">[] = [
      { type: "counter", amount: 0 },
      { type: "counter", amount: 0.0001 },
      { type: "tag", marks: [] },
      { type: "tag", marks: [{ value_id, count: 2_147_483_648 }] },
    ];
    for (const body of invalidBodies) {
      expect((await api.PUT(entryPath, { params, body })).response.status).toBe(400);
    }
  }));

test("Scale Entries use levels from their own Rhythm", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: { name: "Energy", kind: "scale", starts_on: date, values: ["Low", "High"] },
    });
    const params = { path: { id: rhythm!.id, date } };
    const level_id = rhythm!.values[1]!.id;
    const rejected = await api.PUT(entryPath, {
      params,
      body: { type: "scale", level_id: Bun.randomUUIDv7() },
    });
    expect(rejected.response.status).toBe(422);
    expect(errorPointers(rejected.error)).toEqual(["#/level_id"]);
    const result = await api.PUT(entryPath, { params, body: { type: "scale", level_id } });
    expect(result.data).toEqual({ date, type: "scale", level_id });
  }));

test("Counter Entries accept decimals at the contract precision", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    const { data: rhythm } = await api.POST("/rhythms", {
      body: {
        name: "Water",
        kind: "counter",
        starts_on: "2026-12-02",
        counter_unit: { singular: "liter" },
        version: { direction: "bad", target: 0.3, target_period: "week" },
      },
    });
    expect(rhythm!.versions[0]!.target).toBe(0.3);
    for (const [day, amount] of [
      ["2026-12-02", 0.1],
      [date, 0.2],
    ] as const) {
      const params = { path: { id: rhythm!.id, date: day } };
      const result = await api.PUT(entryPath, { params, body: { type: "counter", amount } });
      expect(result.data).toEqual({ date: day, type: "counter", amount });
    }
  }));

test("recording writes serialize with Rhythm deletion and moving the start later", () =>
  withPooledServer(async ({ api, clock }) => {
    clock.set("2026-12-03T12:00:00Z");
    for (const write of ["entry", "note"] as const) {
      for (const change of ["delete", "move"] as const) {
        const { data: rhythm } = await api.POST("/rhythms", {
          body: { name: "Walk", kind: "check", starts_on: date },
        });
        const id = rhythm!.id;
        const params = { path: { id, date } };
        const first = { params: { path: { id, starts_on: date } } };
        if (change === "move") {
          const later = { params: { path: { id, starts_on: "2026-12-04" } }, body: {} };
          expect((await api.PUT("/rhythms/{id}/versions/{starts_on}", later)).response.status).toBe(
            200,
          );
        }
        const [recording, edit] = await Promise.all([
          write === "entry"
            ? api.PUT(entryPath, { params, body: check })
            : api.PUT(notePath, { params, body: note }),
          change === "delete"
            ? api.DELETE("/rhythms/{id}", { params: { path: { id } } })
            : api.DELETE("/rhythms/{id}/versions/{starts_on}", first),
        ]);

        const editWon = change === "delete" ? [404, 204] : [422, 200];
        expect([[200, 409], editWon]).toContainEqual([
          recording.response.status,
          edit.response.status,
        ]);
        if (recording.response.status === 200) {
          expect(
            (await api.DELETE(write === "entry" ? entryPath : notePath, { params })).response
              .status,
          ).toBe(204);
        }
      }
    }
  }));

const missingId = "0190f3a2-7c1e-7b3d-9a4f-2c8e5d6b1a90";
const missing = { params: { path: { id: missingId, date } } };

test("recording writes require a Device and reject cross-site cookie authentication", () =>
  withServer(async ({ clientFor, cookieClientFor, loginWithCookie }) => {
    const { token } = await loginWithCookie();
    for (const [api, status] of [
      [clientFor(), 401],
      [cookieClientFor(token, { "sec-fetch-site": "cross-site" }), 403],
    ] as const) {
      expect((await api.PUT(entryPath, { ...missing, body: check })).response.status).toBe(status);
      expect((await api.DELETE(entryPath, missing)).response.status).toBe(status);
      expect((await api.PUT(notePath, { ...missing, body: note })).response.status).toBe(status);
      expect((await api.DELETE(notePath, missing)).response.status).toBe(status);
    }
  }));

test("recording writes validate paths and require an existing Rhythm", () =>
  withServer(async ({ api }) => {
    const invalid = { params: { path: { id: missingId, date: "2026-02-29" } } };
    const headers = { "content-type": "text/plain" };
    expect((await api.PUT(entryPath, { ...invalid, body: check })).response.status).toBe(400);
    expect((await api.PUT(notePath, { ...invalid, body: note })).response.status).toBe(400);
    expect((await api.DELETE(entryPath, invalid)).response.status).toBe(400);
    expect((await api.DELETE(notePath, invalid)).response.status).toBe(400);
    expect((await api.PUT(entryPath, { ...missing, headers, body: check })).response.status).toBe(
      415,
    );
    expect((await api.PUT(notePath, { ...missing, headers, body: note })).response.status).toBe(
      415,
    );
    expect((await api.PUT(entryPath, { ...missing, body: check })).response.status).toBe(404);
    expect((await api.PUT(notePath, { ...missing, body: note })).response.status).toBe(404);
  }));

test("recording writes reject unknown fields and blank or overlong Notes", () =>
  withServer(async ({ api, login, url }) => {
    const { token } = await login();
    const raw = await fetch(url(`/rhythms/${missingId}/entries/${date}`), {
      method: "PUT",
      headers: {
        ...contractVersion,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "tag",
        marks: [{ value_id: missingId, count: 1, "wrong/field": true }],
      }),
    });
    await expectContractResponse("PUT", entryPath, raw.clone());
    expect(raw.status).toBe(400);
    expect(errorPointers(await raw.json())).toEqual(["#/marks/0/wrong~1field"]);
    for (const text of [" \n ", "🍀".repeat(501)]) {
      const invalid = await api.PUT(notePath, { ...missing, body: { text } });
      expect(invalid.response.status).toBe(400);
      expect(errorPointers(invalid.error)).toEqual(["#/text"]);
    }
  }));

test("all recording routes return the contract's 500 on database failure", async () => {
  const client = new SQL(Bun.env.DATABASE_URL!);
  await client.close();
  using server = serve(drizzle({ client }), {
    passwordHash: masterPasswordHash(),
    hostname: "127.0.0.1",
    port: 0,
  });
  const api = contractClient(server.url.href.replace(/\/$/, ""), {
    authorization: "Bearer jrnl_any",
  });
  expect((await api.PUT(entryPath, { ...missing, body: check })).response.status).toBe(500);
  expect((await api.DELETE(entryPath, missing)).response.status).toBe(500);
  expect((await api.PUT(notePath, { ...missing, body: note })).response.status).toBe(500);
  expect((await api.DELETE(notePath, missing)).response.status).toBe(500);
});
