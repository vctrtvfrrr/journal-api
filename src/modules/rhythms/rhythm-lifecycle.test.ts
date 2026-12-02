import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { withPooledServer, withServer } from "../../../test/api";
import { contractClient, type ContractClient } from "../../../test/contract";
import { masterPasswordHash } from "../../config";
import { serve } from "../../server";

const walk = { name: "Walk", kind: "check", starts_on: "2026-11-30" } as const;
const decemberPause = { starts_on: "2026-12-10", ends_on: "2026-12-20" };

test("creates a Pause and rejects another Pause that shares an endpoint", () =>
  withServer(async ({ api, clock }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const params = { path: { id: rhythm!.id } };

    clock.set("2026-12-01T14:00:00Z");
    const pause = await api.POST("/rhythms/{id}/pauses", { params, body: decemberPause });
    expect(pause.response.status).toBe(201);
    expect(pause.data!.pauses).toEqual([
      {
        id: expect.any(String),
        ...decemberPause,
      },
    ]);
    expect(pause.data!.updated_at).toBe("2026-12-01T14:00:00.000Z");

    const conflict = await api.POST("/rhythms/{id}/pauses", {
      params,
      body: { starts_on: "2026-12-20", ends_on: "2026-12-22" },
    });
    expect(conflict.response.status).toBe(409);
    expect((await api.GET("/rhythms/{id}", { params })).data).toEqual(pause.data);
  }));

test("opens an End that overlaps a Pause and rejects a second End", () =>
  withServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const params = { path: { id: rhythm!.id } };
    const pause = await api.POST("/rhythms/{id}/pauses", { params, body: decemberPause });
    const end = await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-01" } });
    expect(end.response.status).toBe(200);
    expect(end.data!.ended_periods).toEqual([{ starts_on: "2026-12-01", ends_on: null }]);
    expect(end.data!.pauses).toEqual(pause.data!.pauses);

    const conflict = await api.POST("/rhythms/{id}/end", {
      params,
      body: { starts_on: "2026-12-21" },
    });
    expect(conflict.response.status).toBe(409);
    expect((await api.GET("/rhythms/{id}", { params })).data).toEqual(end.data);
  }));

test("reactivates a Rhythm inside a Pause and preserves both intervals", () =>
  withServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const params = { path: { id: rhythm!.id } };
    await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-01" } });
    const pause = await api.POST("/rhythms/{id}/pauses", { params, body: decemberPause });
    expect(pause.response.status).toBe(201);

    const resumed = await api.POST("/rhythms/{id}/reactivation", {
      params,
      body: { on: "2026-12-15" },
    });
    expect(resumed.response.status).toBe(200);
    expect(resumed.data!.ended_periods).toEqual([
      { starts_on: "2026-12-01", ends_on: "2026-12-14" },
    ]);
    expect(resumed.data!.pauses).toEqual(pause.data!.pauses);

    expect(
      (
        await api.POST("/rhythms/{id}/end", {
          params,
          body: { starts_on: "2026-11-30" },
        })
      ).response.status,
    ).toBe(409);
    expect(
      (
        await api.POST("/rhythms/{id}/end", {
          params,
          body: { starts_on: "2026-12-14" },
        })
      ).response.status,
    ).toBe(409);
    expect(
      (
        await api.POST("/rhythms/{id}/end", {
          params,
          body: { starts_on: "2026-12-15" },
        })
      ).response.status,
    ).toBe(200);

    const erased = await api.POST("/rhythms/{id}/reactivation", {
      params,
      body: { on: "2026-12-15" },
    });
    expect(erased.response.status).toBe(200);
    expect(erased.data!.ended_periods).toEqual(resumed.data!.ended_periods);
    expect(erased.data!.pauses).toEqual(resumed.data!.pauses);
  }));

test("deletes only a Pause belonging to the selected Rhythm", () =>
  withServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const { data: otherRhythm } = await api.POST("/rhythms", { body: walk });
    const { data } = await api.POST("/rhythms/{id}/pauses", {
      params: { path: { id: rhythm!.id } },
      body: decemberPause,
    });
    const pause_id = data!.pauses[0]!.id;
    expect(
      (
        await api.DELETE("/rhythms/{id}/pauses/{pause_id}", {
          params: { path: { id: otherRhythm!.id, pause_id } },
        })
      ).response.status,
    ).toBe(404);
    const deleted = await api.DELETE("/rhythms/{id}/pauses/{pause_id}", {
      params: { path: { id: rhythm!.id, pause_id } },
    });
    expect(deleted.response.status).toBe(200);
    expect(deleted.data!.pauses).toEqual([]);
  }));

test("changing the first version preserves earlier lifecycle history", () =>
  withServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const id = rhythm!.id;
    const params = { path: { id } };
    await api.POST("/rhythms/{id}/pauses", { params, body: decemberPause });
    await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-01" } });
    const resumed = await api.POST("/rhythms/{id}/reactivation", {
      params,
      body: { on: "2026-12-15" },
    });
    expect(resumed.response.status).toBe(200);
    await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: "2026-12-21" } },
      body: {},
    });
    const moved = await api.DELETE("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: walk.starts_on } },
    });
    expect(moved.response.status).toBe(200);
    expect(moved.data!.versions[0]!.starts_on).toBe("2026-12-21");
    expect(moved.data!.pauses).toEqual(resumed.data!.pauses);
    expect(moved.data!.ended_periods).toEqual(resumed.data!.ended_periods);
  }));

test("serializes competing reactivations and a new End", () =>
  withPooledServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const params = { path: { id: rhythm!.id } };
    await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-01" } });
    const reactivate = () =>
      api.POST("/rhythms/{id}/reactivation", {
        params,
        body: { on: "2026-12-15" },
      });

    const [first, second, end] = await Promise.all([
      reactivate(),
      reactivate(),
      api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-16" } }),
    ]);
    expect([first, second].filter(({ response }) => response.status === 200)).toHaveLength(1);
    const rejected = first.response.status === 200 ? second : first;
    const endedPeriods = (await api.GET("/rhythms/{id}", { params })).data!.ended_periods;
    const firstPeriod = { starts_on: "2026-12-01", ends_on: "2026-12-14" };
    if (end.response.status === 200) {
      expect([400, 409]).toContain(rejected.response.status);
      expect(endedPeriods).toEqual([firstPeriod, { starts_on: "2026-12-16", ends_on: null }]);
    } else {
      expect(end.response.status).toBe(409);
      expect(rejected.response.status).toBe(409);
      expect(endedPeriods).toEqual([firstPeriod]);
    }
  }));

test("serializes creation of intersecting Pauses", () =>
  withPooledServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const params = { path: { id: rhythm!.id } };
    const results = await Promise.all([
      api.POST("/rhythms/{id}/pauses", { params, body: decemberPause }),
      api.POST("/rhythms/{id}/pauses", {
        params,
        body: { starts_on: "2026-12-12", ends_on: "2026-12-13" },
      }),
    ]);
    expect(results.map(({ response }) => response.status).sort()).toEqual([201, 409]);
    const created = results.find(({ response }) => response.status === 201);
    const result = await api.GET("/rhythms/{id}", { params });
    expect(result.data!.pauses).toEqual(created!.data!.pauses);
    expect(result.data!.pauses).toHaveLength(1);
  }));

test("rejects invalid lifecycle identifiers, dates and transitions", () =>
  withServer(async ({ api }) => {
    const { data: rhythm } = await api.POST("/rhythms", { body: walk });
    const id = rhythm!.id;
    const params = { path: { id } };
    const inverted = await api.POST("/rhythms/{id}/pauses", {
      params,
      body: { starts_on: "2026-12-11", ends_on: "2026-12-10" },
    });
    expect(inverted.response.status).toBe(400);
    expect(inverted.error).toMatchObject({ errors: [{ pointer: "#/ends_on" }] });

    const invalidDate = await api.POST("/rhythms/{id}/pauses", {
      params,
      body: { starts_on: "2026-11-31", ends_on: "2026-12-10" },
    });
    expect(invalidDate.response.status).toBe(400);
    expect(invalidDate.error).toMatchObject({ errors: [{ pointer: "#/starts_on" }] });

    const earlier = { starts_on: "2026-11-29" };
    expect(
      (
        await api.POST("/rhythms/{id}/pauses", {
          params,
          body: { ...decemberPause, ...earlier },
        })
      ).response.status,
    ).toBe(400);
    expect((await api.POST("/rhythms/{id}/end", { params, body: earlier })).response.status).toBe(
      400,
    );
    expect(
      (
        await api.DELETE("/rhythms/{id}/pauses/{pause_id}", {
          params: { path: { id, pause_id: "invalid" } },
        })
      ).response.status,
    ).toBe(400);
    const reactivation = { params, body: { on: "2026-11-30" } };
    expect((await api.POST("/rhythms/{id}/reactivation", reactivation)).response.status).toBe(409);
    await api.POST("/rhythms/{id}/end", { params, body: { starts_on: "2026-12-01" } });
    expect((await api.POST("/rhythms/{id}/reactivation", reactivation)).response.status).toBe(400);
  }));

const missingId = "0190f3a2-7c1e-7b3d-9a4f-2c8e5d6b1a90";

async function postLifecycleRequests(api: ContractClient, headers?: Record<string, string>) {
  const params = { path: { id: missingId } };
  return [
    (await api.POST("/rhythms/{id}/pauses", { params, headers, body: decemberPause })).response
      .status,
    (
      await api.POST("/rhythms/{id}/end", {
        params,
        headers,
        body: { starts_on: "2026-12-01" },
      })
    ).response.status,
    (
      await api.POST("/rhythms/{id}/reactivation", {
        params,
        headers,
        body: { on: "2026-12-15" },
      })
    ).response.status,
  ];
}

async function expectLifecycleStatus(api: ContractClient, status: number) {
  const statuses = await postLifecycleRequests(api);
  const deleted = await api.DELETE("/rhythms/{id}/pauses/{pause_id}", {
    params: { path: { id: missingId, pause_id: missingId } },
  });
  expect([...statuses, deleted.response.status]).toEqual([status, status, status, status]);
}

test("reports a missing Rhythm on every lifecycle route", () =>
  withServer(({ api }) => expectLifecycleStatus(api, 404)));

test("requires a Device on every lifecycle route", () =>
  withServer(({ clientFor }) => expectLifecycleStatus(clientFor(), 401)));

test("rejects cross-site cookie writes on every lifecycle route", () =>
  withServer(async ({ cookieClientFor, loginWithCookie }) => {
    const { token } = await loginWithCookie();
    await expectLifecycleStatus(cookieClientFor(token, { "sec-fetch-site": "cross-site" }), 403);
  }));

test("requires JSON bodies on lifecycle POSTs", () =>
  withServer(async ({ api }) => {
    expect(await postLifecycleRequests(api, { "content-type": "text/plain" })).toEqual([
      415, 415, 415,
    ]);
  }));

test("returns 500 for database failures on every lifecycle route", async () => {
  const client = new SQL(Bun.env.DATABASE_URL!);
  await client.close();
  using server = serve(drizzle({ client }), {
    passwordHash: masterPasswordHash(),
    hostname: "127.0.0.1",
    port: 0,
  });
  await expectLifecycleStatus(
    contractClient(server.url.href.replace(/\/$/, ""), { authorization: "Bearer jrnl_any" }),
    500,
  );
});
