import { describe, expect, test } from "bun:test";
import { errorPointers, withServer } from "../../../test/api";

const INBOX = "00000000-0000-7000-8000-000000000001";
const id = "0190f3a4-0000-7000-8000-0000000b0a7d";
const deletedId = "0190f3a4-0000-7000-8000-0000000b0a7e";

describe("GET /projects", () => {
  test("always lists the Inbox", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.GET("/projects");

      expect(response.status).toBe(200);
      expect(data).toEqual([
        {
          id: INBOX,
          name: "Inbox",
          created_at: expect.any(String),
          updated_at: expect.any(String),
        },
      ]);
    });
  });

  test("lists Projects that are not deleted", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`
        INSERT INTO projects (id, name, deleted_at) VALUES
          (${id}, 'House', NULL),
          (${deletedId}, 'Old', now())
      `;

      const { data } = await api.GET("/projects");

      expect(data!.map((project) => project.name).toSorted()).toEqual(["House", "Inbox"]);
    });
  });
});

describe("POST /projects", () => {
  test("creates a Project with a server-generated UUIDv7 and returns its location", async () => {
    await withServer(async ({ api }) => {
      const { data: project, response } = await api.POST("/projects", {
        body: { name: "  House  " },
      });

      expect(response.status).toBe(201);
      expect(project).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        name: "House",
        created_at: expect.any(String),
        updated_at: project!.created_at,
      });
      expect(response.headers.get("location")).toBe(`/projects/${project!.id}`);
    });
  });

  test.each([
    ["a missing name", {}],
    ["a blank name", { name: " \u0085 " }],
    ["a name over 30 characters", { name: "a".repeat(31) }],
    ["a null name", { name: null }],
  ])("rejects %s", async (_, body) => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/projects", { body: body as never });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/name"]);
    });
  });

  test("accepts a name of 30 characters", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.POST("/projects", { body: { name: "a".repeat(30) } });

      expect(response.status).toBe(201);
    });
  });

  test("returns 409 when the name is the Inbox's, ignoring case", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/projects", { body: { name: "inbox" } });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: "A project named inbox already exists." });
    });
  });

  test("reuses the name of a deleted Project", async () => {
    await withServer(async ({ api }) => {
      const { data: first } = await api.POST("/projects", { body: { name: "House" } });
      await api.DELETE("/projects/{id}", { params: { path: { id: first!.id } } });

      const { response } = await api.POST("/projects", { body: { name: "House" } });

      expect(response.status).toBe(201);
    });
  });
});

describe("GET /projects/:id", () => {
  test("returns the Inbox", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.GET("/projects/{id}", {
        params: { path: { id: INBOX } },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ id: INBOX, name: "Inbox" });
    });
  });

  test("returns 404 when the Project does not exist or was deleted", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO projects (id, name, deleted_at) VALUES (${deletedId}, 'Old', now())`;

      for (const missing of [id, deletedId]) {
        const { error, response } = await api.GET("/projects/{id}", {
          params: { path: { id: missing } },
        });
        expect(response.status).toBe(404);
        expect(error).toMatchObject({ detail: `Project ${missing} does not exist.` });
      }
    });
  });

  test("returns 400 when the ID is not a UUIDv7", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.GET("/projects/{id}", {
        params: { path: { id: "abc" } },
      });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({ detail: "Project ID must be a UUIDv7." });
    });
  });
});

describe("PUT /projects/:id", () => {
  test("creates the Project under the client ID", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.PUT("/projects/{id}", {
        params: { path: { id } },
        body: { name: "Garden" },
      });

      expect(response.status).toBe(201);
      expect(response.headers.get("location")).toBe(`/projects/${id}`);
      expect(data).toMatchObject({ id, name: "Garden" });
    });
  });

  test("renames an existing Project, keeping created_at", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`
        INSERT INTO projects (id, name, created_at, updated_at)
        VALUES (${id}, 'Garden', '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
      `;

      const { data, response } = await api.PUT("/projects/{id}", {
        params: { path: { id } },
        body: { name: "Yard" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ id, name: "Yard", created_at: "2026-01-01T10:00:00.000Z" });
      expect(data!.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("returns 409 when the ID belongs to a deleted Project", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO projects (id, name, deleted_at) VALUES (${id}, 'Old', now())`;

      const { error, response } = await api.PUT("/projects/{id}", {
        params: { path: { id } },
        body: { name: "New" },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: `Project ${id} was deleted.` });
    });
  });

  test("returns 409 when another Project has the name", async () => {
    await withServer(async ({ api }) => {
      await api.POST("/projects", { body: { name: "House" } });

      const { error, response } = await api.PUT("/projects/{id}", {
        params: { path: { id } },
        body: { name: "HOUSE" },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: "A project named HOUSE already exists." });
    });
  });

  test("keeps the Inbox when its name stays Inbox", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.PUT("/projects/{id}", {
        params: { path: { id: INBOX } },
        body: { name: "Inbox" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ id: INBOX, name: "Inbox" });
    });
  });

  test("returns 409 when the request renames the Inbox", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.PUT("/projects/{id}", {
        params: { path: { id: INBOX } },
        body: { name: "House" },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: "The Inbox cannot be renamed." });
    });
  });
});

describe("PATCH /projects/:id", () => {
  test("renames the Project", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO projects (id, name) VALUES (${id}, 'House')`;

      const { data, response } = await api.PATCH("/projects/{id}", {
        params: { path: { id } },
        body: { name: "Home" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ id, name: "Home" });
    });
  });

  test("returns the Project unchanged for an empty body", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`
        INSERT INTO projects (id, name, updated_at) VALUES (${id}, 'House', '2026-01-01T10:00:00Z')
      `;

      const { data, response } = await api.PATCH("/projects/{id}", {
        params: { path: { id } },
        body: {},
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ name: "House", updated_at: "2026-01-01T10:00:00.000Z" });
    });
  });

  test("rejects a null name", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO projects (id, name) VALUES (${id}, 'House')`;

      const { error, response } = await api.PATCH("/projects/{id}", {
        params: { path: { id } },
        body: { name: null } as never,
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/name"]);
    });
  });

  test("returns 404 when the Project does not exist", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.PATCH("/projects/{id}", {
        params: { path: { id } },
        body: { name: "Home" },
      });

      expect(response.status).toBe(404);
      expect(error).toMatchObject({ detail: `Project ${id} does not exist.` });
    });
  });

  test("returns 409 when another Project has the name", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO projects (id, name) VALUES (${id}, 'House')`;

      const { response } = await api.PATCH("/projects/{id}", {
        params: { path: { id } },
        body: { name: "INBOX" },
      });

      expect(response.status).toBe(409);
    });
  });

  test("returns 409 when the request renames the Inbox, even only its case", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.PATCH("/projects/{id}", {
        params: { path: { id: INBOX } },
        body: { name: "inbox" },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: "The Inbox cannot be renamed." });
    });
  });

  test("accepts the Inbox's own name with surrounding whitespace", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.PATCH("/projects/{id}", {
        params: { path: { id: INBOX } },
        body: { name: " Inbox " },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ name: "Inbox" });
    });
  });
});

describe("DELETE /projects/:id", () => {
  test("deletes the Project, which then disappears", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO projects (id, name) VALUES (${id}, 'House')`;

      const { response } = await api.DELETE("/projects/{id}", { params: { path: { id } } });
      const { response: lookup } = await api.GET("/projects/{id}", { params: { path: { id } } });
      const { data: list } = await api.GET("/projects");

      expect(response.status).toBe(204);
      expect(lookup.status).toBe(404);
      expect(list!.map((project) => project.id)).toEqual([INBOX]);
    });
  });

  test("returns 404 when the Project does not exist", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.DELETE("/projects/{id}", {
        params: { path: { id } },
      });

      expect(response.status).toBe(404);
      expect(error).toMatchObject({ detail: `Project ${id} does not exist.` });
    });
  });

  test("returns 409 for the Inbox", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.DELETE("/projects/{id}", {
        params: { path: { id: INBOX } },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: "The Inbox cannot be deleted." });
    });
  });

  test("returns 400 when the ID is not a UUIDv7", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.DELETE("/projects/{id}", { params: { path: { id: "abc" } } });

      expect(response.status).toBe(400);
    });
  });
});
