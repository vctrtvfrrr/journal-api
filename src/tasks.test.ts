import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { connectDatabase } from "./db";
import { serve } from "./main";

type Api = (path: string) => URL;

interface TaskBody {
  id: string;
  title: string;
  description: string | null;
  status: string;
  priority: number;
  created_at: string;
  updated_at: string;
}

function sendJson(url: URL, method: string, body: unknown) {
  return fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function withTaskServer(run: (api: Api, client: SQL) => Promise<void>) {
  await using pool = connectDatabase().$client;
  using client = await pool.reserve();

  await client`BEGIN`;
  try {
    using server = serve(drizzle({ client }), { hostname: "127.0.0.1", port: 0 });
    await run((path) => new URL(path, server.url), client);
  } finally {
    await client`ROLLBACK`;
  }
}

describe("GET /tasks", () => {
  test("returns an empty JSON array when there are no tasks", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks"));

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/json");
      expect(await response.json()).toEqual([]);
    });
  });

  test("lists active tasks by priority, creation date, and ID", async () => {
    await withTaskServer(async (api, client) => {
      const first = "00000000-0000-4000-8000-000000000001";
      const second = "00000000-0000-4000-8000-000000000002";
      const older = "00000000-0000-4000-8000-000000000003";
      const normal = "00000000-0000-4000-8000-000000000004";
      const deleted = "00000000-0000-4000-8000-000000000005";

      await client`
      INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at, deleted_at)
      VALUES
        (${second}, 'Second', NULL, 'done', 1, '2026-01-02T14:00:00Z', DEFAULT, NULL),
        (${older}, 'Older', NULL, 'todo', 1, '2026-01-01T14:00:00Z', DEFAULT, NULL),
        (${deleted}, 'Deleted', NULL, 'todo', 1, '2026-01-03T14:00:00Z', DEFAULT, now()),
        (${normal}, 'Normal', NULL, DEFAULT, DEFAULT, '2026-01-04T14:00:00Z', DEFAULT, NULL),
        (${first}, 'First', 'Details', 'doing', 1, '2026-01-02T11:00:00-03:00', '2026-01-02T15:00:00Z', NULL)
    `;

      const response = await fetch(api("/tasks"));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        {
          id: first,
          title: "First",
          description: "Details",
          status: "doing",
          priority: 1,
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
    await withTaskServer(async (api, client) => {
      const id = "00000000-0000-4000-8000-000000000001";
      await client`
        INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
        VALUES (${id}, 'Write report', 'Q3 numbers', 'doing', 2, '2026-01-02T14:00:00Z', '2026-01-03T09:30:00Z')
      `;

      const response = await fetch(api(`/tasks/${id}`));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        id,
        title: "Write report",
        description: "Q3 numbers",
        status: "doing",
        priority: 2,
        created_at: "2026-01-02T14:00:00.000Z",
        updated_at: "2026-01-03T09:30:00.000Z",
      });
    });
  });

  test("returns 404 problem details when the task does not exist", async () => {
    await withTaskServer(async (api) => {
      const id = "00000000-0000-4000-8000-000000000009";

      const response = await fetch(api(`/tasks/${id}`));

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json()).toEqual({
        type: "about:blank",
        title: "Not Found",
        status: 404,
        detail: `Task ${id} does not exist.`,
      });
    });
  });

  test("returns 404 when the task was deleted", async () => {
    await withTaskServer(async (api, client) => {
      const id = "00000000-0000-4000-8000-000000000001";
      await client`INSERT INTO tasks (id, title, deleted_at) VALUES (${id}, 'Gone', now())`;

      const response = await fetch(api(`/tasks/${id}`));

      expect(response.status).toBe(404);
    });
  });

  test("returns 400 problem details when the ID is not a UUID", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks/abc"));

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json()).toMatchObject({
        status: 400,
        detail: "Task ID must be a UUID.",
      });
    });
  });
});

describe("POST /tasks", () => {
  test("creates a task with a server-generated UUIDv7 and returns its location", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Buy milk",
          description: "2 liters",
          status: "doing",
          priority: 1,
        }),
      });

      expect(response.status).toBe(201);
      const task = (await response.json()) as TaskBody;
      expect(task).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        title: "Buy milk",
        description: "2 liters",
        status: "doing",
        priority: 1,
        created_at: expect.any(String),
        updated_at: task.created_at,
      });
      expect(response.headers.get("location")).toBe(`/tasks/${task.id}`);

      const stored = await fetch(api(`/tasks/${task.id}`));
      expect(await stored.json()).toEqual(task);
    });
  });

  test("returns 400 problem details listing each invalid field", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks"), "POST", { priority: 6, status: "blocked" });

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      const body = (await response.json()) as { detail: string; errors: { pointer: string }[] };
      expect(body).toMatchObject({ type: "about:blank", title: "Bad Request", status: 400 });
      expect(body.errors.map((error) => error.pointer).sort()).toEqual([
        "#/priority",
        "#/status",
        "#/title",
      ]);
    });
  });

  test("treats null fields as absent and applies defaults", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks"), "POST", {
        title: "Call mom",
        description: null,
        status: null,
        priority: null,
      });

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        title: "Call mom",
        description: null,
        status: "todo",
        priority: 3,
      });
    });
  });

  test("trims title and description, storing a blank description as null", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks"), "POST", {
        title: "  Pay rent  ",
        description: "   ",
      });

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ title: "Pay rent", description: null });
    });
  });

  test("trims the next-line character that PostgreSQL treats as whitespace", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks"), "POST", {
        title: "\u0085Pay rent\u0085",
        description: "\u0085",
      });

      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ title: "Pay rent", description: null });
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
    ["a client ID", { title: "Ok", id: "00000000-0000-4000-8000-000000000001" }, "#/id"],
    ["a read-only timestamp", { title: "Ok", created_at: "2026-01-01T00:00:00Z" }, "#/created_at"],
  ])("rejects %s", async (_, body, pointer) => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks"), "POST", body);

      expect(response.status).toBe(400);
      const problem = (await response.json()) as { errors: { pointer: string }[] };
      expect(problem.errors.map((error) => error.pointer)).toEqual([pointer]);
    });
  });

  test("returns 415 when the body is not JSON", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks"), {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ title: "Buy milk" }),
      });

      expect(response.status).toBe(415);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test("accepts a JSON content type with parameters", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks"), {
        method: "POST",
        headers: { "content-type": "Application/JSON; charset=utf-8" },
        body: JSON.stringify({ title: "Buy milk" }),
      });

      expect(response.status).toBe(201);
    });
  });

  test("returns 400 when the JSON is malformed", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ title:",
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        detail: "The request body must be valid JSON.",
      });
    });
  });

  test("returns 400 when the JSON is not an object", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks"), "POST", ["Buy milk"]);

      expect(response.status).toBe(400);
    });
  });
});

describe("PUT /tasks/:id", () => {
  test("creates the task under the client ID and returns its location", async () => {
    await withTaskServer(async (api) => {
      const id = "00000000-0000-4000-8000-000000000001";

      const response = await sendJson(api(`/tasks/${id}`), "PUT", {
        title: "Water plants",
        priority: 2,
      });

      expect(response.status).toBe(201);
      expect(response.headers.get("location")).toBe(`/tasks/${id}`);
      const task = (await response.json()) as TaskBody;
      expect(task).toMatchObject({
        id,
        title: "Water plants",
        description: null,
        status: "todo",
        priority: 2,
      });

      const stored = await fetch(api(`/tasks/${id}`));
      expect(await stored.json()).toEqual(task);
    });
  });

  test("replaces an existing task, resetting omitted fields and keeping created_at", async () => {
    await withTaskServer(async (api, client) => {
      const id = "00000000-0000-4000-8000-000000000001";
      await client`
        INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
        VALUES (${id}, 'Old', 'Old details', 'done', 1, '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
      `;

      const response = await sendJson(api(`/tasks/${id}`), "PUT", { title: "New" });

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      const task = (await response.json()) as TaskBody;
      expect(task).toMatchObject({
        id,
        title: "New",
        description: null,
        status: "todo",
        priority: 3,
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(task.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("returns 409 when the ID belongs to a deleted task", async () => {
    await withTaskServer(async (api, client) => {
      const id = "00000000-0000-4000-8000-000000000001";
      await client`INSERT INTO tasks (id, title, deleted_at) VALUES (${id}, 'Gone', now())`;

      const response = await sendJson(api(`/tasks/${id}`), "PUT", { title: "Back" });

      expect(response.status).toBe(409);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json()).toMatchObject({
        title: "Conflict",
        detail: `Task ${id} was deleted.`,
      });
    });
  });

  test("requires a title, even when it is sent as null", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks/00000000-0000-4000-8000-000000000001"), "PUT", {
        title: null,
      });

      expect(response.status).toBe(400);
      const problem = (await response.json()) as { errors: { pointer: string }[] };
      expect(problem.errors.map((error) => error.pointer)).toEqual(["#/title"]);
    });
  });

  test("rejects an ID in the body", async () => {
    await withTaskServer(async (api) => {
      const id = "00000000-0000-4000-8000-000000000001";

      const response = await sendJson(api(`/tasks/${id}`), "PUT", { id, title: "Water plants" });

      expect(response.status).toBe(400);
    });
  });

  test("returns 400 when the ID is not a UUID", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api("/tasks/abc"), "PUT", { title: "Water plants" });

      expect(response.status).toBe(400);
    });
  });
});

describe("PATCH /tasks/:id", () => {
  const id = "00000000-0000-4000-8000-000000000001";

  async function insertTask(client: SQL) {
    await client`
      INSERT INTO tasks (id, title, description, status, priority, created_at, updated_at)
      VALUES (${id}, 'Draft', 'Details', 'todo', 2, '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
    `;
  }

  test("updates only the fields sent and refreshes updated_at", async () => {
    await withTaskServer(async (api, client) => {
      await insertTask(client);

      const response = await sendJson(api(`/tasks/${id}`), "PATCH", {
        status: "done",
        priority: 5,
      });

      expect(response.status).toBe(200);
      const task = (await response.json()) as TaskBody;
      expect(task).toMatchObject({
        id,
        title: "Draft",
        description: "Details",
        status: "done",
        priority: 5,
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(task.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("clears the description with an empty string and ignores null fields", async () => {
    await withTaskServer(async (api, client) => {
      await insertTask(client);

      const response = await sendJson(api(`/tasks/${id}`), "PATCH", {
        description: "",
        title: null,
        status: null,
        priority: null,
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        title: "Draft",
        description: null,
        status: "todo",
        priority: 2,
      });
    });
  });

  test.each([
    ["an empty body", {}],
    ["a body with only null fields", { title: null, description: null }],
  ])("returns the task unchanged for %s", async (_, body) => {
    await withTaskServer(async (api, client) => {
      await insertTask(client);

      const response = await sendJson(api(`/tasks/${id}`), "PATCH", body);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        id,
        title: "Draft",
        description: "Details",
        status: "todo",
        priority: 2,
        created_at: "2026-01-01T10:00:00.000Z",
        updated_at: "2026-01-01T10:00:00.000Z",
      });
    });
  });

  test("returns 404 when the task does not exist or was deleted", async () => {
    await withTaskServer(async (api, client) => {
      const deleted = "00000000-0000-4000-8000-000000000002";
      await client`INSERT INTO tasks (id, title, deleted_at) VALUES (${deleted}, 'Gone', now())`;

      for (const missing of [id, deleted]) {
        const response = await sendJson(api(`/tasks/${missing}`), "PATCH", { status: "done" });
        expect(response.status).toBe(404);
      }
    });
  });

  test("returns 404 for an empty body when the task does not exist", async () => {
    await withTaskServer(async (api) => {
      const response = await sendJson(api(`/tasks/${id}`), "PATCH", {});

      expect(response.status).toBe(404);
    });
  });

  test.each([
    ["an empty title", { title: "" }, "#/title"],
    ["an empty status", { status: "" }, "#/status"],
    ["a read-only field", { updated_at: "2026-01-01T00:00:00Z" }, "#/updated_at"],
    ["a read-only field set to null", { created_at: null }, "#/created_at"],
  ])("rejects %s", async (_, body, pointer) => {
    await withTaskServer(async (api, client) => {
      await insertTask(client);

      const response = await sendJson(api(`/tasks/${id}`), "PATCH", body);

      expect(response.status).toBe(400);
      const problem = (await response.json()) as { errors: { pointer: string }[] };
      expect(problem.errors.map((error) => error.pointer)).toEqual([pointer]);
    });
  });
});

describe("DELETE /tasks/:id", () => {
  const id = "00000000-0000-4000-8000-000000000001";

  test("deletes the task, which then disappears from every endpoint", async () => {
    await withTaskServer(async (api, client) => {
      await client`INSERT INTO tasks (id, title) VALUES (${id}, 'Done soon')`;

      const response = await fetch(api(`/tasks/${id}`), { method: "DELETE" });

      expect(response.status).toBe(204);
      expect(await response.text()).toBe("");
      expect((await fetch(api(`/tasks/${id}`))).status).toBe(404);
      expect(await (await fetch(api("/tasks"))).json()).toEqual([]);
      expect((await fetch(api(`/tasks/${id}`), { method: "DELETE" })).status).toBe(404);
    });
  });

  test("returns 404 when the task does not exist", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api(`/tasks/${id}`), { method: "DELETE" });

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test("returns 400 when the ID is not a UUID", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/tasks/abc"), { method: "DELETE" });

      expect(response.status).toBe(400);
    });
  });
});

describe("routing and failures", () => {
  test("returns 404 problem details for an unknown route", async () => {
    await withTaskServer(async (api) => {
      const response = await fetch(api("/projects"));

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json()).toMatchObject({ title: "Not Found", status: 404 });
    });
  });

  test.each([
    ["DELETE", "/tasks", "GET, POST"],
    ["POST", "/tasks/00000000-0000-4000-8000-000000000001", "GET, PUT, PATCH, DELETE"],
  ])("returns 405 with the allowed methods for %s %s", async (method, path, allow) => {
    await withTaskServer(async (api) => {
      const response = await fetch(api(path), { method });

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe(allow);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test("returns 500 problem details without internal details when the database fails", async () => {
    const client = new SQL(Bun.env.DATABASE_URL!);
    await client.close();
    using server = serve(drizzle({ client }), { hostname: "127.0.0.1", port: 0 });

    const response = await fetch(new URL("/tasks", server.url));

    expect(response.status).toBe(500);
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
      detail: "An unexpected error occurred.",
    });
  });
});
