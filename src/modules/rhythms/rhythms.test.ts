import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { masterPasswordHash } from "../../config";
import { serve } from "../../server";
import { contractClient } from "../../../test/contract";
import { withPooledServer, withServer } from "../../../test/api";

test("creates a Scale and resolves its initial Target to the selected level", () =>
  withServer(async ({ api }) => {
    const { response, data } = await api.POST("/rhythms", {
      body: {
        name: "Energy",
        kind: "scale",
        starts_on: "2026-11-30",
        values: ["Low", "Medium", "High"],
        version: { target_level_position: 2, target_period: "day" },
      },
    });

    expect(response.status).toBe(201);
    expect(response.headers.get("location")).toBe(`/rhythms/${data!.id}`);
    expect(data!.values.map(({ label }) => label)).toEqual(["Low", "Medium", "High"]);
    expect(data!.versions).toEqual([
      {
        starts_on: "2026-11-30",
        direction: "good",
        target: null,
        target_level_id: data!.values[1]!.id,
        target_period: "day",
        schedule: null,
        step: null,
      },
    ]);
  }));

test("retains catalog IDs and historical Targets when replacing Scale levels", () =>
  withServer(async ({ api, clock }) => {
    clock.set("2026-11-30T14:00:00Z");
    const { data: created } = await api.POST("/rhythms", {
      body: {
        name: "Energy",
        kind: "scale",
        starts_on: "2026-11-30",
        values: ["Low", "Medium", "High"],
        version: { target_level_position: 2, target_period: "day" },
      },
    });
    const params = { path: { id: created!.id } };
    const [low, medium, high] = created!.values;

    clock.set("2026-12-02T14:00:00Z");
    const renamed = await api.PATCH("/rhythms/{id}", {
      params,
      body: {
        values: [{ label: "Very low" }, low!, { id: medium!.id, label: "Moderate" }, high!],
      },
    });
    expect(renamed.response.status).toBe(200);
    expect(renamed.data!.values.slice(1)).toEqual([low!, { ...medium!, label: "Moderate" }, high!]);
    expect(renamed.data!.versions[0]!.target_level_id).toBe(medium!.id);
    expect(renamed.data!.created_at).toBe("2026-11-30T14:00:00.000Z");
    expect(renamed.data!.updated_at).toBe("2026-12-02T14:00:00.000Z");

    const conflict = await api.PATCH("/rhythms/{id}", {
      params,
      body: { values: [high!, low!] },
    });
    expect(conflict.response.status).toBe(409);
    expect((await api.GET("/rhythms/{id}", { params })).data).toEqual(renamed.data);
    expect((await api.GET("/rhythms")).data).toEqual([renamed.data!]);
  }));

test("rejects a Scale Target position outside the new catalog", () =>
  withServer(async ({ api }) => {
    const result = await api.POST("/rhythms", {
      body: {
        name: "Energy",
        kind: "scale",
        starts_on: "2026-11-30",
        values: ["Low", "Medium", "High"],
        version: { target_level_position: 4, target_period: "day" },
      },
    });
    expect(result.response.status).toBe(422);
    expect(result.error).toMatchObject({
      errors: [{ pointer: "#/version/target_level_position" }],
    });
    expect((await api.GET("/rhythms")).data).toEqual([]);
  }));

const rhythmBody = { name: "Walk", kind: "check", starts_on: "2026-11-30" } as const;
const rhythmId = "0190f3a2-7c1e-7b3d-9a4f-2c8e5d6b1a90";
const byId = { params: { path: { id: rhythmId } } };
const byVersion = { params: { path: { id: rhythmId, starts_on: "2026-11-30" } } };

test("a Rhythm Version PUT replaces the configuration and can move the start earlier", () =>
  withServer(async ({ api }) => {
    const { data } = await api.POST("/rhythms", {
      body: { ...rhythmBody, version: { target: 3, target_period: "week" } },
    });
    const id = data!.id;
    const initial = { params: { path: { id, starts_on: "2026-11-30" } } };
    const wednesday = { params: { path: { id, starts_on: "2026-12-02" } } };
    const earlier = { params: { path: { id, starts_on: "2026-11-29" } } };
    expect((await api.DELETE("/rhythms/{id}/versions/{starts_on}", initial)).response.status).toBe(
      409,
    );

    const future = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      ...wednesday,
      body: { direction: "bad", target: 0, target_period: "day", schedule: { type: "daily" } },
    });
    expect(future.response.status).toBe(200);
    expect(future.data!.versions[1]).toMatchObject({ direction: "bad", target: 0 });

    const replaced = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      ...wednesday,
      body: {},
    });
    expect(replaced.response.status).toBe(200);
    expect(replaced.data!.versions).toEqual([
      data!.versions[0]!,
      {
        starts_on: "2026-12-02",
        direction: "good",
        target: null,
        target_level_id: null,
        target_period: null,
        schedule: null,
        step: null,
      },
    ]);
    const backdated = await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      ...earlier,
      body: { direction: "bad", target: 0, target_period: "week" },
    });
    expect(backdated.response.status).toBe(200);
    expect(backdated.data!.versions[0]).toMatchObject({ starts_on: "2026-11-29", target: 0 });

    const deleted = await api.DELETE("/rhythms/{id}/versions/{starts_on}", earlier);
    expect(deleted.response.status).toBe(200);
    expect(deleted.data!.versions).toEqual(replaced.data!.versions);
    expect((await api.DELETE("/rhythms/{id}/versions/{starts_on}", earlier)).response.status).toBe(
      404,
    );
  }));

test("keeps exact Counter precision and the version step when renaming its unit", () =>
  withServer(async ({ api }) => {
    const { data } = await api.POST("/rhythms", {
      body: {
        ...rhythmBody,
        kind: "counter",
        counter_unit: { singular: "litre" },
        version: { step: 1.001, target: 999999999.999, target_period: "month" },
      },
    });
    expect(data!.counter_unit).toEqual({ singular: "litre", plural: "litre" });
    const params = { path: { id: data!.id } };
    const edited = await api.PATCH("/rhythms/{id}", {
      params,
      body: { counter_unit: { singular: "liter", plural: "liters" } },
    });
    expect(edited.data!.counter_unit).toEqual({ singular: "liter", plural: "liters" });
    expect(edited.data!.versions[0]).toMatchObject({ step: 1.001, target: 999999999.999 });
    expect(
      (
        await api.PUT("/rhythms/{id}/versions/{starts_on}", {
          params: { path: { id: data!.id, starts_on: "2026-12-02" } },
          body: { step: 1.0001 },
        })
      ).response.status,
    ).toBe(400);
  }));

test("serializes a catalog removal with a concurrent Scale Target write", () =>
  withPooledServer(async ({ api }) => {
    const { data } = await api.POST("/rhythms", {
      body: { ...rhythmBody, kind: "scale", values: ["Low", "Medium", "High"] },
    });
    const [low, medium, high] = data!.values;
    const id = data!.id;
    const [edit, target] = await Promise.all([
      api.PATCH("/rhythms/{id}", { params: { path: { id } }, body: { values: [low!, high!] } }),
      api.PUT("/rhythms/{id}/versions/{starts_on}", {
        params: { path: { id, starts_on: "2026-12-01" } },
        body: { target_level_id: medium!.id, target_period: "day" },
      }),
    ]);
    expect([
      [200, 422],
      [409, 200],
    ]).toContainEqual([edit.response.status, target.response.status]);
    const latest = await api.GET("/rhythms/{id}", { params: { path: { id } } });
    const levelPresent = latest.data!.values.some((value) => value.id === medium!.id);
    expect(levelPresent).toBe(target.response.status === 200);
  }));

test("deletes an empty Rhythm with its catalog and versions", () =>
  withServer(async ({ api }) => {
    const { data } = await api.POST("/rhythms", {
      body: {
        ...rhythmBody,
        kind: "scale",
        values: ["Low", "High"],
        version: { target_level_position: 2, target_period: "day" },
      },
    });
    const params = { path: { id: data!.id } };
    expect((await api.DELETE("/rhythms/{id}", { params })).response.status).toBe(204);
    expect((await api.DELETE("/rhythms/{id}", { params })).response.status).toBe(404);
    expect((await api.GET("/rhythms/{id}", { params })).response.status).toBe(404);
  }));

test("a recording protects the Rhythm and its effective start", () =>
  withServer(async ({ api, sql }) => {
    const { data } = await api.POST("/rhythms", { body: rhythmBody });
    const id = data!.id;
    // Recording endpoints are added in the next slice. Insert a persisted Note as setup.
    await sql`INSERT INTO rhythm_notes (rhythm_id, date, text) VALUES (${id}, '2026-11-30', 'Sore knee')`;
    await api.PUT("/rhythms/{id}/versions/{starts_on}", {
      params: { path: { id, starts_on: "2026-12-01" } },
      body: {},
    });
    const params = { path: { id } };
    const versionParams = { path: { id, starts_on: "2026-11-30" } };
    expect((await api.DELETE("/rhythms/{id}", { params })).response.status).toBe(409);
    expect(
      (await api.DELETE("/rhythms/{id}/versions/{starts_on}", { params: versionParams })).response
        .status,
    ).toBe(409);
    expect((await api.GET("/rhythms/{id}", { params })).data!.versions[0]!.starts_on).toBe(
      "2026-11-30",
    );
  }));

test("distinguishes malformed configuration, missing resources, and incompatible changes", () =>
  withServer(async ({ api }) => {
    expect(
      (await api.GET("/rhythms", { headers: { "contract-version": "invalid" } })).response.status,
    ).toBe(400);
    expect(
      (await api.POST("/rhythms", { body: { ...rhythmBody, name: "  " } })).response.status,
    ).toBe(400);
    expect(
      (await api.GET("/rhythms/{id}", { params: { path: { id: "invalid" } } })).response.status,
    ).toBe(400);
    expect(
      (await api.DELETE("/rhythms/{id}", { params: { path: { id: "invalid" } } })).response.status,
    ).toBe(400);
    expect(
      (await api.PATCH("/rhythms/{id}", { ...byId, body: { name: "" } })).response.status,
    ).toBe(400);
    expect(
      (await api.PATCH("/rhythms/{id}", { ...byId, body: { name: "Walk outside" } })).response
        .status,
    ).toBe(404);
    expect(
      (await api.PUT("/rhythms/{id}/versions/{starts_on}", { ...byVersion, body: {} })).response
        .status,
    ).toBe(404);
    expect(
      (
        await api.DELETE("/rhythms/{id}/versions/{starts_on}", {
          params: { path: { id: rhythmId, starts_on: "2026-02-30" } },
        })
      ).response.status,
    ).toBe(400);

    const { data } = await api.POST("/rhythms", { body: rhythmBody });
    expect(
      (
        await api.PATCH("/rhythms/{id}", {
          params: { path: { id: data!.id } },
          body: { values: [{ label: "Other" }] },
        })
      ).response.status,
    ).toBe(422);
    expect(
      (
        await api.PUT("/rhythms/{id}/versions/{starts_on}", {
          params: { path: { id: data!.id, starts_on: "2026-12-01" } },
          body: { target: 0, target_period: "week" },
        })
      ).response.status,
    ).toBe(422);
  }));

test("requires a Device for all Rhythm configuration routes", () =>
  withServer(async ({ clientFor }) => {
    const api = clientFor();
    expect((await api.GET("/rhythms")).response.status).toBe(401);
    expect((await api.POST("/rhythms", { body: rhythmBody })).response.status).toBe(401);
    expect((await api.GET("/rhythms/{id}", byId)).response.status).toBe(401);
    expect((await api.PATCH("/rhythms/{id}", { ...byId, body: {} })).response.status).toBe(401);
    expect((await api.DELETE("/rhythms/{id}", byId)).response.status).toBe(401);
    expect(
      (await api.PUT("/rhythms/{id}/versions/{starts_on}", { ...byVersion, body: {} })).response
        .status,
    ).toBe(401);
    expect(
      (await api.DELETE("/rhythms/{id}/versions/{starts_on}", byVersion)).response.status,
    ).toBe(401);
  }));

test("rejects cross-site cookie writes to Rhythm configuration routes", () =>
  withServer(async ({ cookieClientFor, loginWithCookie }) => {
    const { token } = await loginWithCookie();
    const api = cookieClientFor(token, { "sec-fetch-site": "cross-site" });
    expect((await api.POST("/rhythms", { body: rhythmBody })).response.status).toBe(403);
    expect((await api.PATCH("/rhythms/{id}", { ...byId, body: {} })).response.status).toBe(403);
    expect((await api.DELETE("/rhythms/{id}", byId)).response.status).toBe(403);
    expect(
      (await api.PUT("/rhythms/{id}/versions/{starts_on}", { ...byVersion, body: {} })).response
        .status,
    ).toBe(403);
    expect(
      (await api.DELETE("/rhythms/{id}/versions/{starts_on}", byVersion)).response.status,
    ).toBe(403);
  }));

test("requires JSON bodies for Rhythm configuration writes", () =>
  withServer(async ({ api }) => {
    const headers = { "content-type": "text/plain" };
    expect((await api.POST("/rhythms", { headers, body: rhythmBody })).response.status).toBe(415);
    expect((await api.PATCH("/rhythms/{id}", { ...byId, headers, body: {} })).response.status).toBe(
      415,
    );
    expect(
      (
        await api.PUT("/rhythms/{id}/versions/{starts_on}", {
          ...byVersion,
          headers,
          body: {},
        })
      ).response.status,
    ).toBe(415);
  }));

test("returns the contract's 500 on database failure for each Rhythm configuration route", async () => {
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
  expect((await api.GET("/rhythms")).response.status).toBe(500);
  expect((await api.POST("/rhythms", { body: rhythmBody })).response.status).toBe(500);
  expect((await api.GET("/rhythms/{id}", byId)).response.status).toBe(500);
  expect((await api.PATCH("/rhythms/{id}", { ...byId, body: {} })).response.status).toBe(500);
  expect((await api.DELETE("/rhythms/{id}", byId)).response.status).toBe(500);
  expect(
    (await api.PUT("/rhythms/{id}/versions/{starts_on}", { ...byVersion, body: {} })).response
      .status,
  ).toBe(500);
  expect((await api.DELETE("/rhythms/{id}/versions/{starts_on}", byVersion)).response.status).toBe(
    500,
  );
});
