import type { SQL } from "bun";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { connectDatabase } from "./db";
import { serve } from "./main";

async function withTaskServer(run: (url: URL, client: SQL) => Promise<void>) {
  await using pool = connectDatabase().$client;
  using client = await pool.reserve();

  await client`BEGIN`;
  try {
    using server = serve(drizzle({ client }), { hostname: "127.0.0.1", port: 0 });
    await run(new URL("/tasks", server.url), client);
  } finally {
    await client`ROLLBACK`;
  }
}

test("GET /tasks returns an empty JSON array when there are no tasks", async () => {
  await withTaskServer(async (url) => {
    const response = await fetch(url);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual([]);
  });
});

test("GET /tasks lists active tasks by priority, creation date, and ID", async () => {
  await withTaskServer(async (url, client) => {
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

    const response = await fetch(url);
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
        deleted_at: null,
      },
      expect.objectContaining({ id: second, status: "done" }),
      expect.objectContaining({ id: older }),
      expect.objectContaining({ id: normal, description: null, priority: 3, status: "todo" }),
    ]);
  });
});
