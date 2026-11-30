import { SQL } from "bun";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import {
  contractVersion,
  errorPointers,
  type TestServer,
  withPooledServer,
  withServer,
} from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";
import { masterPasswordHash } from "../../config";
import type { Schema } from "../../http/json";
import { serve } from "../../server";

const springfield = {
  id: 4250542,
  name: "Springfield",
  admin1: "Illinois",
  country_code: "US",
  latitude: 39.80172,
  longitude: -89.64371,
  timezone: "America/Chicago",
};
const otherSpringfield = {
  ...springfield,
  id: 4951788,
  admin1: "Massachusetts",
  timezone: "America/New_York",
};
const joinville = {
  id: 3459712,
  name: "Joinville",
  country_code: "BR",
  latitude: -26.30444,
  longitude: -48.84556,
  timezone: "America/Sao_Paulo",
};

function search({ api }: TestServer, q: string) {
  return api.GET("/weather/cities", { params: { query: { q } } });
}

function change({ api }: TestServer, city_id: string) {
  return api.POST("/weather/city-change", { body: { city_id } });
}

function stays({ api }: TestServer, query: { from?: string; to?: string } = {}) {
  return api.GET("/weather/stays", { params: { query } });
}

test("saves search results in provider order with stable IDs and distinguishes homonyms", async () => {
  await withServer(async (server) => {
    server.openMeteo.respondWith(() => Response.json({ results: [otherSpringfield, springfield] }));
    const first = await search(server, "  Springfield  ");
    expect(server.openMeteo.requests[0]?.hostname).toBe("geocoding-api.open-meteo.com");
    expect(server.openMeteo.requests[0]?.searchParams.get("name")).toBe("Springfield");
    expect(first.data).toEqual([
      {
        id: expect.any(String),
        name: "Springfield",
        region: "Massachusetts",
        country_code: "US",
        latitude: 39.80172,
        longitude: -89.64371,
        time_zone: "America/New_York",
      },
      {
        id: expect.any(String),
        name: "Springfield",
        region: "Illinois",
        country_code: "US",
        latitude: 39.80172,
        longitude: -89.64371,
        time_zone: "America/Chicago",
      },
    ]);
    const [massachusetts, illinois] = first.data!;
    expect(massachusetts!.id).not.toBe(illinois!.id);

    server.openMeteo.respondWith(() => Response.json({ results: [springfield] }));
    expect((await search(server, "Spring")).data).toEqual([illinois!]);

    server.openMeteo.respondWith(() => Response.json({ generationtime_ms: 1 }));
    expect((await search(server, "nowhere")).data).toEqual([]);
  });
});

test("uses zero for a coordinate omitted by Open-Meteo", async () => {
  await withServer(async (server) => {
    server.openMeteo.respondWith(() =>
      Response.json({
        results: [
          {
            id: 7420459,
            name: "Greenwich",
            country_code: "GB",
            latitude: 51.47793,
            timezone: "Europe/London",
          },
        ],
      }),
    );
    expect((await search(server, "Greenwich")).data).toEqual([
      {
        id: expect.any(String),
        name: "Greenwich",
        region: null,
        country_code: "GB",
        latitude: 51.47793,
        longitude: 0,
        time_zone: "Europe/London",
      },
    ]);
  });
});

test("validates the search and reports provider failures", async () => {
  await withServer(async (server) => {
    expect((await search(server, " ")).response.status).toBe(400);
    expect((await search(server, "a".repeat(101))).response.status).toBe(400);
    expect(server.openMeteo.requests).toHaveLength(0);
    expect((await search(server, "Joinville")).response.status).toBe(503);

    server.openMeteo.respondWith(() => new Response("invalid JSON"));
    expect((await search(server, "Joinville")).response.status).toBe(503);

    server.openMeteo.respondWith(() => {
      throw new Error("network failure");
    });
    expect((await search(server, "Joinville")).response.status).toBe(503);
  });
});

test("schedules, replaces and cancels a pending Stay while preserving the City Timeline", async () => {
  await withServer(async (server) => {
    const { clock, openMeteo } = server;
    openMeteo.respondWith(() =>
      Response.json({ results: [joinville, springfield, otherSpringfield] }),
    );
    const [first, second, third] = (await search(server, "city")).data!;
    expect(first!.region).toBeNull();
    const at16 = "2026-11-30T16:00:00.000Z";
    const at17 = "2026-11-30T17:00:00.000Z";
    const at18 = "2026-11-30T18:00:00.000Z";
    const firstStay = { city: first!, start: at16, end: null };
    const thirdStay = { city: third!, start: at17, end: null };

    clock.set("2026-11-30T15:40:00Z");
    expect((await stays(server)).data).toEqual([]);
    expect((await change(server, second!.id)).data).toEqual([
      { city: second!, start: at16, end: null },
    ]);
    expect((await change(server, first!.id)).data).toEqual([firstStay]);

    clock.set(at16);
    expect((await change(server, second!.id)).data).toEqual([
      { ...firstStay, end: at17 },
      { city: second!, start: at17, end: null },
    ]);
    expect((await change(server, third!.id)).data).toEqual([
      { ...firstStay, end: at17 },
      thirdStay,
    ]);
    expect(
      (await stays(server, { from: "2016-12-31T23:59:60Z", to: "2017-01-01T00:00:00Z" })).data,
    ).toEqual([]);
    expect((await stays(server, { from: "0000-01-01T00:00:00Z", to: at17 })).data).toEqual([
      { ...firstStay, end: at17 },
    ]);
    expect(
      (
        await stays(server, {
          from: at17,
          to: "2026-11-30T17:00:00.000000001Z",
        })
      ).data,
    ).toEqual([thirdStay]);
    expect((await stays(server, { from: "2026-11-30T14:00:00-03:00" })).data).toEqual([thirdStay]);
    expect((await stays(server, { from: "2026-11-30T16:30:00Z", to: at18 })).data).toEqual([
      { ...firstStay, end: at17 },
      thirdStay,
    ]);

    expect((await change(server, first!.id.toUpperCase())).data).toEqual([firstStay]);
    expect((await stays(server)).data).toEqual([firstStay]);
    expect((await change(server, first!.id)).data).toEqual([firstStay]);
    await change(server, third!.id);

    clock.set(at17);
    expect((await change(server, first!.id)).data).toEqual([
      { ...thirdStay, end: at18 },
      { ...firstStay, start: at18 },
    ]);
    expect((await stays(server)).data).toEqual([
      { ...firstStay, end: at17 },
      { ...thirdStay, end: at18 },
      { ...firstStay, start: at18 },
    ]);
  });
});

test("rejects unknown cities, malformed changes and invalid Stay ranges", async () => {
  await withServer(async (server) => {
    const unknown = await change(server, Bun.randomUUIDv7());
    expect(unknown.response.status).toBe(422);
    expect(errorPointers(unknown.error)).toEqual(["#/city_id"]);
    expect((await change(server, crypto.randomUUID())).response.status).toBe(400);

    const valid = "2026-11-30T16:00:00Z";
    for (const query of [
      { from: "2026-11-30" },
      { from: "2016-12-31T12:59:60Z" },
      { to: "2026-02-30T16:00:00Z" },
      { from: valid, to: "2026-11-30T13:00:00-03:00" },
      { from: valid, to: "2026-11-30T15:59:59Z" },
    ]) {
      expect((await stays(server, query)).response.status).toBe(400);
    }
    expect((await stays(server)).data).toEqual([]);
  });
});

test("keeps one pending Stay when city changes arrive concurrently", async () => {
  await withPooledServer(async (server) => {
    server.clock.set("2026-11-30T15:40:00Z");
    server.openMeteo.respondWith(() => Response.json({ results: [joinville, springfield] }));
    const cities = (await search(server, "city")).data!;
    const changes = await Promise.all(cities.map(({ id }) => change(server, id)));

    expect(changes.map(({ response }) => response.status)).toEqual([200, 200]);
    const actual = (await stays(server)).data!;
    expect(actual).toHaveLength(1);
    expect(cities).toContainEqual(actual[0]!.city);
    expect(actual[0]).toMatchObject({ start: "2026-11-30T16:00:00.000Z", end: null });
  });
});

function correct({ api }: TestServer, city_id: string, start: string, end: string) {
  return api.POST("/weather/city-corrections", { body: { city_id, start, end } });
}

async function threeCities(server: TestServer) {
  server.openMeteo.respondWith(() =>
    Response.json({ results: [joinville, springfield, otherSpringfield] }),
  );
  return (await search(server, "city")).data! as [City, City, City];
}

type City = Schema<"WeatherCity">;

test("splits a Stay in three when correcting its middle and keeps the following Stays", async () => {
  await withServer(async (server) => {
    const [first, second, third] = await threeCities(server);
    server.clock.set("2026-11-20T09:40:00Z");
    await change(server, first.id);
    server.clock.set("2026-11-27T23:10:00Z");
    await change(server, second.id);
    server.clock.set("2026-11-30T15:40:00Z");

    const corrected = await correct(
      server,
      third.id,
      "2026-11-23T10:00:00Z",
      "2026-11-25T18:00:00Z",
    );
    expect(corrected.response.status).toBe(200);
    expect(corrected.data).toEqual([
      { city: third, start: "2026-11-23T10:00:00.000Z", end: "2026-11-25T18:00:00.000Z" },
    ]);
    expect((await stays(server)).data).toEqual([
      { city: first, start: "2026-11-20T10:00:00.000Z", end: "2026-11-23T10:00:00.000Z" },
      { city: third, start: "2026-11-23T10:00:00.000Z", end: "2026-11-25T18:00:00.000Z" },
      { city: first, start: "2026-11-25T18:00:00.000Z", end: "2026-11-28T00:00:00.000Z" },
      { city: second, start: "2026-11-28T00:00:00.000Z", end: null },
    ]);

    expect(
      (await correct(server, first.id, "2026-11-23T07:00:00-03:00", "2026-11-25T18:00:00Z")).data,
    ).toEqual([
      { city: first, start: "2026-11-20T10:00:00.000Z", end: "2026-11-28T00:00:00.000Z" },
    ]);
    expect(
      (await correct(server, second.id, "2026-11-26T00:00:00Z", "2026-11-28T00:00:00Z")).data,
    ).toEqual([{ city: second, start: "2026-11-26T00:00:00.000Z", end: null }]);
    expect((await stays(server)).data).toEqual([
      { city: first, start: "2026-11-20T10:00:00.000Z", end: "2026-11-26T00:00:00.000Z" },
      { city: second, start: "2026-11-26T00:00:00.000Z", end: null },
    ]);
  });
});

test("makes a correction before the first Stay the new start of the City Timeline", async () => {
  await withServer(async (server) => {
    const [first, second] = await threeCities(server);
    server.clock.set("2026-11-30T15:40:00Z");
    expect(
      (await correct(server, second.id, "2026-11-10T00:00:00Z", "2026-11-15T00:00:00Z")).data,
    ).toEqual([
      { city: second, start: "2026-11-10T00:00:00.000Z", end: "2026-11-15T00:00:00.000Z" },
    ]);
    expect((await stays(server)).data).toEqual([
      { city: second, start: "2026-11-10T00:00:00.000Z", end: "2026-11-15T00:00:00.000Z" },
    ]);

    server.clock.set("2026-11-20T09:40:00Z");
    await change(server, first.id);
    server.clock.set("2026-11-30T15:40:00Z");
    await correct(server, first.id, "2026-11-18T00:00:00Z", "2026-11-20T10:00:00Z");
    await correct(server, second.id, "2017-01-01T00:00:00Z", "2026-11-12T00:00:00Z");
    expect((await stays(server)).data).toEqual([
      { city: second, start: "2017-01-01T00:00:00.000Z", end: "2026-11-15T00:00:00.000Z" },
      { city: first, start: "2026-11-18T00:00:00.000Z", end: null },
    ]);

    const { data } = await server.api.GET("/weather/days/{date}", {
      params: { path: { date: "2026-11-16" } },
    });
    expect(data!.time_zone).toBe(first.time_zone);
    for (const hour of data!.hours) {
      expect(hour).toMatchObject({ city: null, status: null, values: null });
    }
  });
});

test("includes the current hour in a correction and preserves a pending Stay", async () => {
  await withServer(async (server) => {
    const [first, second, third] = await threeCities(server);
    server.clock.set("2026-11-30T09:40:00Z");
    await change(server, first.id);
    server.clock.set("2026-11-30T15:40:00Z");

    expect(
      (await correct(server, third.id, "2026-11-30T15:00:00Z", "2026-11-30T16:00:00Z")).data,
    ).toEqual([
      { city: third, start: "2026-11-30T15:00:00.000Z", end: "2026-11-30T16:00:00.000Z" },
    ]);
    expect((await stays(server, { from: "2026-11-30T15:00:00Z" })).data).toEqual([
      { city: third, start: "2026-11-30T15:00:00.000Z", end: "2026-11-30T16:00:00.000Z" },
      { city: first, start: "2026-11-30T16:00:00.000Z", end: null },
    ]);

    await change(server, second.id);
    await correct(server, third.id, "2026-11-30T14:00:00Z", "2026-11-30T16:00:00Z");
    expect((await stays(server)).data).toEqual([
      { city: first, start: "2026-11-30T10:00:00.000Z", end: "2026-11-30T14:00:00.000Z" },
      { city: third, start: "2026-11-30T14:00:00.000Z", end: "2026-11-30T16:00:00.000Z" },
      { city: second, start: "2026-11-30T16:00:00.000Z", end: null },
    ]);
  });
});

test("rejects corrections with invalid bounds, unknown cities or future hours", async () => {
  await withServer(async (server) => {
    const [city] = await threeCities(server);
    server.clock.set("2026-11-30T15:40:00Z");
    const before = (await stays(server)).data;

    for (const [start, end, pointers] of [
      ["2026-11-30T10:30:00Z", "2026-11-30T11:00:00Z", ["#/start"]],
      ["2026-11-30T10:00:00Z", "2026-11-30T11:00:00.5Z", ["#/end"]],
      ["2026-11-30T10:00:00.0001Z", "2026-11-30T11:00:00+00:30", ["#/start", "#/end"]],
      ["2016-12-31T23:00:00Z", "2017-01-01T01:00:00Z", ["#/start"]],
      ["2026-11-30T10:00:00Z", "2026-11-30T10:00:00Z", ["#/end"]],
      ["2026-11-30T10:00:00Z", "2026-11-30T09:00:00Z", ["#/end"]],
      ["2026-11-30", "2026-11-30T09:00:00Z", ["#/start"]],
    ] as const) {
      const rejected = await correct(server, city.id, start, end);
      expect(rejected.response.status).toBe(400);
      expect(errorPointers(rejected.error)).toEqual([...pointers]);
    }

    const unknown = await correct(
      server,
      Bun.randomUUIDv7(),
      "2026-11-30T10:00:00Z",
      "2026-11-30T11:00:00Z",
    );
    expect(unknown.response.status).toBe(422);
    expect(errorPointers(unknown.error)).toEqual(["#/city_id"]);

    const future = await correct(server, city.id, "2026-11-30T15:00:00Z", "2026-11-30T17:00:00Z");
    expect(future.response.status).toBe(422);
    expect(future.error).toMatchObject({
      errors: [
        {
          pointer: "#/end",
          detail: "Must be at most the end of the current hour, 2026-11-30T16:00:00Z.",
        },
      ],
    });
    expect((await stays(server)).data).toEqual(before);
  });
});

test("returns the contract's 500 for the Weather routes when the database fails", async () => {
  const client = new SQL(Bun.env.DATABASE_URL!);
  await client.close();
  using server = serve(drizzle({ client }), {
    passwordHash: masterPasswordHash(),
    hostname: "127.0.0.1",
    port: 0,
  });

  for (const [method, path] of [
    ["GET", "/weather/cities"],
    ["GET", "/weather/stays"],
    ["POST", "/weather/city-change"],
    ["POST", "/weather/city-corrections"],
  ] as const) {
    const response = await fetch(new URL(path, server.url), {
      method,
      headers: { ...contractVersion, authorization: "Bearer jrnl_any" },
    });
    await expectContractResponse(method, path, response);
    expect(response.status).toBe(500);
  }

  const response = await fetch(new URL("/weather/days/today", server.url), {
    headers: { ...contractVersion, authorization: "Bearer jrnl_any" },
  });
  await expectContractResponse("GET", "/weather/days/{date}", response);
  expect(response.status).toBe(500);
});
