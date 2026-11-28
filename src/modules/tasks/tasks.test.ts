import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { masterPasswordHash } from "../../config";
import { serve } from "../../server";
import { type TestServer, contractVersion, errorPointers, withServer } from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";
import { INBOX_ID as INBOX } from "../projects/projects.table";

async function authorized(login: TestServer["login"]) {
  const { token } = await login();
  return { ...contractVersion, authorization: `Bearer ${token}` };
}

describe("GET /tasks", () => {
  test("returns an empty JSON array when there are no tasks", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.GET("/tasks");

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(data).toEqual([]);
    });
  });

  test("lists tasks that are not deleted, ordered by priority, creation date, and ID", async () => {
    await withServer(async ({ api, sql }) => {
      const first = "00000000-0000-7000-8000-000000000001";
      const second = "00000000-0000-7000-8000-000000000002";
      const older = "00000000-0000-7000-8000-000000000003";
      const normal = "00000000-0000-7000-8000-000000000004";
      const deleted = "00000000-0000-7000-8000-000000000005";

      await sql`
      INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at, deleted_at)
      VALUES
        (${second}, 'Second', NULL, 'done', 1, '2026-01-02T14:00:00Z', DEFAULT, NULL),
        (${older}, 'Older', NULL, 'todo', 1, '2026-01-01T14:00:00Z', DEFAULT, NULL),
        (${deleted}, 'Deleted', NULL, 'todo', 1, '2026-01-03T14:00:00Z', DEFAULT, now()),
        (${normal}, 'Normal', NULL, DEFAULT, DEFAULT, '2026-01-04T14:00:00Z', DEFAULT, NULL),
        (${first}, 'First', 'Details', 'doing', 1, '2026-01-02T11:00:00-03:00', '2026-01-02T15:00:00Z', NULL)
    `;

      const { data, response } = await api.GET("/tasks");
      expect(response.status).toBe(200);
      expect(data).toEqual([
        {
          id: first,
          project_id: INBOX,
          parent_id: null,
          title: "First",
          description: "Details",
          status: "doing",
          priority: 1,
          date: null,
          created_at: "2026-01-02T14:00:00.000Z",
          updated_at: "2026-01-02T15:00:00.000Z",
        },
        expect.objectContaining({ id: second, status: "done" }),
        expect.objectContaining({ id: older }),
        expect.objectContaining({ id: normal, description: null, priority: 3, status: "todo" }),
      ]);
    });
  });
});

describe("GET /tasks/:id", () => {
  test("returns the task", async () => {
    await withServer(async ({ api, sql }) => {
      const id = "00000000-0000-7000-8000-000000000001";
      await sql`
        INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
        VALUES (${id}, 'Write report', 'Q3 numbers', 'doing', 2, '2026-01-02T14:00:00Z', '2026-01-03T09:30:00Z')
      `;

      const { data, response } = await api.GET("/tasks/{id}", { params: { path: { id } } });

      expect(response.status).toBe(200);
      expect(data).toEqual({
        id,
        project_id: INBOX,
        parent_id: null,
        title: "Write report",
        description: "Q3 numbers",
        status: "doing",
        priority: 2,
        date: null,
        created_at: "2026-01-02T14:00:00.000Z",
        updated_at: "2026-01-03T09:30:00.000Z",
      });
    });
  });

  test("returns 404 problem details when the task does not exist", async () => {
    await withServer(async ({ api }) => {
      const id = "00000000-0000-7000-8000-000000000009";

      const { error, response } = await api.GET("/tasks/{id}", { params: { path: { id } } });

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toEqual({
        type: "about:blank",
        title: "Not Found",
        status: 404,
        detail: `Task ${id} does not exist.`,
      });
    });
  });

  test("returns 404 when the task was deleted", async () => {
    await withServer(async ({ api, sql }) => {
      const id = "00000000-0000-7000-8000-000000000001";
      await sql`INSERT INTO tasks (id, title, deleted_at) VALUES (${id}, 'Gone', now())`;

      const { response } = await api.GET("/tasks/{id}", { params: { path: { id } } });

      expect(response.status).toBe(404);
    });
  });

  test("returns 400 problem details when the ID is not a UUID", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.GET("/tasks/{id}", { params: { path: { id: "abc" } } });

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toMatchObject({
        status: 400,
        detail: "Task ID must be a UUIDv7.",
      });
    });
  });
});

describe("POST /tasks", () => {
  test("creates a task with a server-generated UUIDv7 and returns its location", async () => {
    await withServer(async ({ api }) => {
      const { data: task, response } = await api.POST("/tasks", {
        body: {
          title: "Buy milk",
          description: "2 liters",
          status: "doing",
          priority: 1,
        },
      });

      expect(response.status).toBe(201);
      expect(task).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        project_id: INBOX,
        parent_id: null,
        title: "Buy milk",
        description: "2 liters",
        status: "doing",
        priority: 1,
        date: null,
        created_at: expect.any(String),
        updated_at: task!.created_at,
      });
      expect(response.headers.get("location")).toBe(`/tasks/${task!.id}`);

      const { data: stored } = await api.GET("/tasks/{id}", {
        params: { path: { id: task!.id } },
      });
      expect(stored).toEqual(task!);
    });
  });

  test("returns 400 problem details listing each invalid field", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/tasks", {
        body: { priority: 6, status: "blocked" } as never,
      });

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toMatchObject({ type: "about:blank", title: "Bad Request", status: 400 });
      expect(errorPointers(error).sort()).toEqual(["#/priority", "#/status", "#/title"]);
    });
  });

  test("stores a null description as no description", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.POST("/tasks", {
        body: { title: "Call mom", description: null },
      });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ title: "Call mom", description: null, status: "todo" });
    });
  });

  test("rejects null in a field that cannot be empty", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/tasks", {
        body: { title: null, status: null, priority: null } as never,
      });

      expect(response.status).toBe(400);
      expect((error as { errors: unknown[] }).errors).toEqual(
        expect.arrayContaining([
          { pointer: "#/title", detail: "Must not be null." },
          { pointer: "#/status", detail: "Must not be null." },
          { pointer: "#/priority", detail: "Must not be null." },
        ]),
      );
    });
  });

  test("trims title and description, storing a blank description as null", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.POST("/tasks", {
        body: {
          title: "  Pay rent  ",
          description: "   ",
        },
      });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ title: "Pay rent", description: null });
    });
  });

  test("trims the next-line character that PostgreSQL treats as whitespace", async () => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.POST("/tasks", {
        body: {
          title: "\u0085Pay rent\u0085",
          description: "\u0085",
        },
      });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ title: "Pay rent", description: null });
    });
  });

  test.each([
    ["an empty title", { title: "" }, "#/title"],
    ["a blank title", { title: "   " }, "#/title"],
    ["a title with only a next-line character", { title: "\u0085" }, "#/title"],
    ["an unknown field set to null", { title: "Ok", color: null }, "#/color"],
    ["a null client ID", { title: "Ok", id: null }, "#/id"],
    ["a title over 200 characters", { title: "a".repeat(201) }, "#/title"],
    [
      "a description over 10,000 characters",
      { title: "Ok", description: "a".repeat(10_001) },
      "#/description",
    ],
    ["an empty status", { title: "Ok", status: "" }, "#/status"],
    ["an empty priority", { title: "Ok", priority: "" }, "#/priority"],
    ["a fractional priority", { title: "Ok", priority: 2.5 }, "#/priority"],
    ["an unknown field", { title: "Ok", color: "red" }, "#/color"],
    ["a client ID", { title: "Ok", id: "00000000-0000-7000-8000-000000000001" }, "#/id"],
    ["a read-only timestamp", { title: "Ok", created_at: "2026-01-01T00:00:00Z" }, "#/created_at"],
  ])("rejects %s", async (_, body, pointer) => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/tasks", { body: body as never });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual([pointer]);
    });
  });

  test("returns 415 when the body is not JSON", async () => {
    await withServer(async ({ login, url }) => {
      const response = await fetch(url("/tasks"), {
        method: "POST",
        headers: { ...(await authorized(login)), "content-type": "text/plain" },
        body: JSON.stringify({ title: "Buy milk" }),
      });
      await expectContractResponse("POST", "/tasks", response.clone());

      expect(response.status).toBe(415);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test("accepts a JSON content type with parameters", async () => {
    await withServer(async ({ login, url }) => {
      const response = await fetch(url("/tasks"), {
        method: "POST",
        headers: {
          ...(await authorized(login)),
          "content-type": "Application/JSON; charset=utf-8",
        },
        body: JSON.stringify({ title: "Buy milk" }),
      });
      await expectContractResponse("POST", "/tasks", response.clone());

      expect(response.status).toBe(201);
    });
  });

  test("returns 400 when the JSON is malformed", async () => {
    await withServer(async ({ login, url }) => {
      const response = await fetch(url("/tasks"), {
        method: "POST",
        headers: { ...(await authorized(login)), "content-type": "application/json" },
        body: "{ title:",
      });
      await expectContractResponse("POST", "/tasks", response.clone());

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        detail: "The request body must be valid JSON.",
      });
    });
  });

  test("returns 400 when the JSON is not an object", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.POST("/tasks", { body: ["Buy milk"] as never });

      expect(response.status).toBe(400);
    });
  });
});

describe("PUT /tasks/:id", () => {
  test("creates the task under the client ID and returns its location", async () => {
    await withServer(async ({ api }) => {
      const id = "00000000-0000-7000-8000-000000000001";

      const { data: task, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Water plants", priority: 2 },
      });

      expect(response.status).toBe(201);
      expect(response.headers.get("location")).toBe(`/tasks/${id}`);
      expect(task).toMatchObject({
        id,
        title: "Water plants",
        description: null,
        status: "todo",
        priority: 2,
      });

      const { data: stored } = await api.GET("/tasks/{id}", { params: { path: { id } } });
      expect(stored).toEqual(task!);
    });
  });

  test("replaces an existing task, resetting omitted fields and keeping created_at", async () => {
    await withServer(async ({ api, sql }) => {
      const id = "00000000-0000-7000-8000-000000000001";
      await sql`
        INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
        VALUES (${id}, 'Old', 'Old details', 'done', 1, '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
      `;

      const { data: task, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "New" },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(task).toMatchObject({
        id,
        title: "New",
        description: null,
        status: "todo",
        priority: 3,
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(task!.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("returns 409 when the ID belongs to a deleted task", async () => {
    await withServer(async ({ api, sql }) => {
      const id = "00000000-0000-7000-8000-000000000001";
      await sql`INSERT INTO tasks (id, title, deleted_at) VALUES (${id}, 'Gone', now())`;

      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Back" },
      });

      expect(response.status).toBe(409);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toMatchObject({
        title: "Conflict",
        detail: `Task ${id} was deleted.`,
      });
    });
  });

  test("requires a title, even when it is sent as null", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id: "00000000-0000-7000-8000-000000000001" } },
        body: { title: null } as never,
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/title"]);
    });
  });

  test("rejects an ID in the body", async () => {
    await withServer(async ({ api }) => {
      const id = "00000000-0000-7000-8000-000000000001";

      const { response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { id, title: "Water plants" } as never,
      });

      expect(response.status).toBe(400);
    });
  });

  test.each([
    ["not a UUID", "abc"],
    ["a UUIDv4", "00000000-0000-4000-8000-000000000001"],
  ])("returns 400 when the ID is %s", async (_, id) => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Water plants" },
      });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({ detail: "Task ID must be a UUIDv7." });
    });
  });
});

describe("PATCH /tasks/:id", () => {
  const id = "00000000-0000-7000-8000-000000000001";
  const byId = { params: { path: { id } } };

  async function insertTask(sql: SQL) {
    await sql`
      INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
      VALUES (${id}, 'Draft', 'Details', 'todo', 2, '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
    `;
  }

  test("updates only the fields sent and refreshes updated_at", async () => {
    await withServer(async ({ api, sql }) => {
      await insertTask(sql);

      const { data: task, response } = await api.PATCH("/tasks/{id}", {
        ...byId,
        body: { status: "done", priority: 5 },
      });

      expect(response.status).toBe(200);
      expect(task).toMatchObject({
        id,
        title: "Draft",
        description: "Details",
        status: "done",
        priority: 5,
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(task!.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test.each([
    ["an empty string", ""],
    ["null", null],
  ])("clears the description with %s", async (_, description) => {
    await withServer(async ({ api, sql }) => {
      await insertTask(sql);

      const { data, response } = await api.PATCH("/tasks/{id}", {
        ...byId,
        body: { description },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ title: "Draft", description: null, priority: 2 });
    });
  });

  test("rejects null in a field that cannot be empty", async () => {
    await withServer(async ({ api, sql }) => {
      await insertTask(sql);

      const { error, response } = await api.PATCH("/tasks/{id}", {
        ...byId,
        body: { title: null, status: null, priority: null } as never,
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error).sort()).toEqual(["#/priority", "#/status", "#/title"]);
    });
  });

  test("returns the task unchanged for an empty body", async () => {
    await withServer(async ({ api, sql }) => {
      await insertTask(sql);

      const { data, response } = await api.PATCH("/tasks/{id}", { ...byId, body: {} });

      expect(response.status).toBe(200);
      expect(data).toEqual({
        id,
        project_id: INBOX,
        parent_id: null,
        title: "Draft",
        description: "Details",
        status: "todo",
        priority: 2,
        date: null,
        created_at: "2026-01-01T10:00:00.000Z",
        updated_at: "2026-01-01T10:00:00.000Z",
      });
    });
  });

  test.each([
    ["its status", { status: "done" }],
    ["its parent", { parent_id: null }],
  ] as const)("returns 404 when changing %s on a missing or deleted task", async (_, body) => {
    await withServer(async ({ api, sql }) => {
      const deleted = "00000000-0000-7000-8000-000000000002";
      await sql`INSERT INTO tasks (id, title, deleted_at) VALUES (${deleted}, 'Gone', now())`;

      for (const missing of [id, deleted]) {
        const { response } = await api.PATCH("/tasks/{id}", {
          params: { path: { id: missing } },
          body,
        });
        expect(response.status).toBe(404);
      }
    });
  });

  test("returns 404 for an empty body when the task does not exist", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.PATCH("/tasks/{id}", { ...byId, body: {} });

      expect(response.status).toBe(404);
    });
  });

  test.each([
    ["an empty title", { title: "" }, "#/title"],
    ["an empty status", { status: "" }, "#/status"],
    ["a read-only field", { updated_at: "2026-01-01T00:00:00Z" }, "#/updated_at"],
    ["a read-only field set to null", { created_at: null }, "#/created_at"],
  ])("rejects %s", async (_, body, pointer) => {
    await withServer(async ({ api, sql }) => {
      await insertTask(sql);

      const { error, response } = await api.PATCH("/tasks/{id}", {
        ...byId,
        body: body as never,
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual([pointer]);
    });
  });
});

describe("DELETE /tasks/:id", () => {
  const id = "00000000-0000-7000-8000-000000000001";
  const byId = { params: { path: { id } } };

  test("deletes the task, which then disappears from every endpoint", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO tasks (id, title) VALUES (${id}, 'Done soon')`;

      const { response } = await api.DELETE("/tasks/{id}", byId);

      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect((await api.GET("/tasks/{id}", byId)).response.status).toBe(404);
      expect((await api.GET("/tasks")).data).toEqual([]);
      expect((await api.DELETE("/tasks/{id}", byId)).response.status).toBe(404);
    });
  });

  test("returns 404 when the task does not exist", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.DELETE("/tasks/{id}", byId);

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test("returns 400 when the ID is not a UUID", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.DELETE("/tasks/{id}", { params: { path: { id: "abc" } } });

      expect(response.status).toBe(400);
    });
  });
});

describe("routing and failures", () => {
  test("returns 404 problem details for an unknown route", async () => {
    await withServer(async ({ login, url }) => {
      const response = await fetch(url("/unknown"), { headers: await authorized(login) });

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json()).toMatchObject({ title: "Not Found", status: 404 });
    });
  });

  test.each([
    ["DELETE", "/tasks", "GET, POST"],
    ["POST", "/tasks/00000000-0000-7000-8000-000000000001", "GET, PUT, PATCH, DELETE"],
  ])("returns 405 with the allowed methods for %s %s", async (method, path, allow) => {
    await withServer(async ({ login, url }) => {
      const response = await fetch(url(path), { method, headers: await authorized(login) });

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe(allow);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test("returns 500 problem details without internal details when the database fails", async () => {
    const client = new SQL(Bun.env.DATABASE_URL!);
    await client.close();
    using server = serve(drizzle({ client }), {
      passwordHash: masterPasswordHash(),
      hostname: "127.0.0.1",
      port: 0,
    });

    const response = await fetch(new URL("/tasks", server.url), {
      headers: { ...contractVersion, authorization: "Bearer jrnl_any" },
    });
    await expectContractResponse("GET", "/tasks", response.clone());

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(response.headers.get("contract-version")).toBe(contractVersion["contract-version"]);
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
      detail: "An unexpected error occurred.",
    });
  });
});
