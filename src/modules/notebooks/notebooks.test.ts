import { describe, expect, test } from "bun:test";
import { errorPointers, withServer } from "../../../test/api";

const id = "00000000-0000-7000-8000-000000000001";

describe("POST /notebooks", () => {
  test("creates a notebook with a server-generated UUIDv7 and returns its location", async () => {
    await withServer(async ({ api }) => {
      const { data: notebook, response } = await api.POST("/notebooks", {
        body: { name: "  Diário  " },
      });

      expect(response.status).toBe(201);
      expect(notebook).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        name: "Diário",
        created_at: expect.any(String),
        updated_at: notebook!.created_at,
      });
      expect(response.headers.get("location")).toBe(`/notebooks/${notebook!.id}`);
      const { data } = await api.GET("/notebooks/{id}", {
        params: { path: { id: notebook!.id } },
      });
      expect(data).toEqual(notebook!);
    });
  });

  test.each([
    ["a missing name", {}],
    ["a blank name", { name: " \u0085 " }],
    ["a name over 20 characters", { name: "a".repeat(21) }],
    ["a null name", { name: null }],
  ])("rejects %s", async (_, body) => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/notebooks", { body: body as never });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/name"]);
    });
  });

  test("returns 409 when a notebook that is not deleted already has the name, ignoring case", async () => {
    await withServer(async ({ api }) => {
      await api.POST("/notebooks", { body: { name: "Plantas" } });

      const { error, response } = await api.POST("/notebooks", { body: { name: "PLANTAS" } });

      expect(response.status).toBe(409);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toMatchObject({ detail: "A notebook named PLANTAS already exists." });
    });
  });

  test("reuses the name of a deleted notebook", async () => {
    await withServer(async ({ api }) => {
      const { data: first } = await api.POST("/notebooks", { body: { name: "Plantas" } });
      await api.DELETE("/notebooks/{id}", { params: { path: { id: first!.id } } });

      const { response } = await api.POST("/notebooks", { body: { name: "Plantas" } });

      expect(response.status).toBe(201);
    });
  });
});

describe("GET /notebooks", () => {
  test("lists notebooks that are not deleted in creation order", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`
        INSERT INTO notebooks (id, name, created_at, deleted_at) VALUES
          ('00000000-0000-7000-8000-000000000001', 'Plantas', '2026-01-02T10:00:00Z', NULL),
          ('00000000-0000-7000-8000-000000000002', 'Diário', '2026-01-01T10:00:00Z', NULL),
          ('00000000-0000-7000-8000-000000000003', 'Velho', '2026-01-03T10:00:00Z', now())
      `;

      const { data, response } = await api.GET("/notebooks");

      expect(response.status).toBe(200);
      expect(data!.map((notebook) => notebook.name)).toEqual(["Diário", "Plantas"]);
    });
  });
});

describe("GET /notebooks/:id", () => {
  test("returns 404 when the notebook does not exist or was deleted", async () => {
    await withServer(async ({ api, sql }) => {
      const deleted = "00000000-0000-7000-8000-000000000002";
      await sql`INSERT INTO notebooks (id, name, deleted_at) VALUES (${deleted}, 'Velho', now())`;

      for (const missing of [id, deleted]) {
        const { error, response } = await api.GET("/notebooks/{id}", {
          params: { path: { id: missing } },
        });
        expect(response.status).toBe(404);
        expect(error).toMatchObject({ detail: `Notebook ${missing} does not exist.` });
      }
    });
  });

  test("returns 400 when the ID is not a UUID", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.GET("/notebooks/{id}", {
        params: { path: { id: "abc" } },
      });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({ detail: "Notebook ID must be a UUIDv7." });
    });
  });
});

describe("PUT /notebooks/:id", () => {
  test("creates the notebook under the client ID and returns its location", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.PUT("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "Faculdade" },
      });

      expect(response.status).toBe(201);
      expect(response.headers.get("location")).toBe(`/notebooks/${id}`);
      expect(data).toMatchObject({ id, name: "Faculdade" });
    });
  });

  test("renames an existing notebook, keeping created_at", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`
        INSERT INTO notebooks (id, name, created_at, updated_at)
        VALUES (${id}, 'Faculdade', '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
      `;

      const { data: notebook, response } = await api.PUT("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "Mestrado" },
      });

      expect(response.status).toBe(200);
      expect(notebook).toMatchObject({
        id,
        name: "Mestrado",
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(notebook!.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("returns 409 when the ID belongs to a deleted notebook", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO notebooks (id, name, deleted_at) VALUES (${id}, 'Velho', now())`;

      const { error, response } = await api.PUT("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "Novo" },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: `Notebook ${id} was deleted.` });
    });
  });

  test("returns 409 when another notebook that is not deleted has the name", async () => {
    await withServer(async ({ api }) => {
      await api.POST("/notebooks", { body: { name: "Diário" } });

      const { response } = await api.PUT("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "diário" },
      });

      expect(response.status).toBe(409);
    });
  });
});

describe("PATCH /notebooks/:id", () => {
  test("renames the notebook", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO notebooks (id, name) VALUES (${id}, 'Faculdade')`;

      const { data, response } = await api.PATCH("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "Estudos" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ id, name: "Estudos" });
    });
  });

  test("rejects a null name", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO notebooks (id, name) VALUES (${id}, 'Faculdade')`;

      const { error, response } = await api.PATCH("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: null } as never,
      });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({ errors: [{ pointer: "#/name", detail: "Must not be null." }] });
    });
  });

  test("returns 409 when another notebook that is not deleted has the name", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO notebooks (id, name) VALUES (${id}, 'Faculdade')`;
      await api.POST("/notebooks", { body: { name: "Diário" } });

      const { response } = await api.PATCH("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "DIÁRIO" },
      });

      expect(response.status).toBe(409);
    });
  });

  test("returns 404 when the notebook was deleted", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO notebooks (id, name, deleted_at) VALUES (${id}, 'Velho', now())`;

      const { response } = await api.PATCH("/notebooks/{id}", {
        params: { path: { id } },
        body: { name: "Novo" },
      });

      expect(response.status).toBe(404);
    });
  });
});

describe("DELETE /notebooks/:id", () => {
  test("deletes a notebook that still has notes, keeping the notes reachable by ID", async () => {
    await withServer(async ({ api }) => {
      const { data: notebook } = await api.POST("/notebooks", { body: { name: "Diário" } });
      const { data: note } = await api.POST("/notes", {
        body: { notebook_id: notebook!.id, content: "Ok", date: "2025" },
      });
      const byId = { params: { path: { id: notebook!.id } } };

      const { response } = await api.DELETE("/notebooks/{id}", byId);

      expect(response.status).toBe(204);
      expect((await api.GET("/notebooks/{id}", byId)).response.status).toBe(404);
      expect((await api.GET("/notebooks")).data).toEqual([]);
      const timeline = await api.GET("/notes", { params: { query: { notebook: notebook!.id } } });
      expect(timeline.response.status).toBe(404);
      const noteById = { params: { path: { id: note!.id } } };
      expect((await api.GET("/notes/{id}", noteById)).response.status).toBe(200);
      expect((await api.DELETE("/notebooks/{id}", byId)).response.status).toBe(404);
    });
  });
});
