import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import type { ContractClient } from "../../../test/contract";
import { withPooledServer, withServer } from "../../../test/api";
import { lockTree } from "./task-tree";

const missing = "00000000-0000-7000-8000-000000000099";
const PAST = "2026-01-01T10:00:00Z";
const PAST_JSON = "2026-01-01T10:00:00.000Z";

function taskClient(api: ContractClient) {
  return {
    async create(title: string, parent_id?: string | null) {
      const { data, error } = await api.POST("/tasks", { body: { title, parent_id } });
      if (!data) throw new Error(`Could not create ${title}: ${JSON.stringify(error)}`);
      return data.id;
    },
    async chain(levels: number) {
      const ids: string[] = [];
      for (let level = 1; level <= levels; level++) {
        ids.push(await this.create(`Level ${level}`, ids.at(-1)));
      }
      return ids;
    },
    get: (id: string) => api.GET("/tasks/{id}", { params: { path: { id } } }),
    move: (id: string, parent_id: string | null) =>
      api.PATCH("/tasks/{id}", { params: { path: { id } }, body: { parent_id } }),
    remove: (id: string) => api.DELETE("/tasks/{id}", { params: { path: { id } } }),
  };
}

function parentProblem(detail: string) {
  return {
    type: "about:blank" as const,
    title: "Unprocessable Content",
    status: 422,
    detail: "The parent Task cannot be used.",
    errors: [{ pointer: "#/parent_id", detail }],
  };
}

const cycle = parentProblem("A Task cannot be under itself or one of its Subtasks.");
const tooDeep = parentProblem("Tasks nest up to four levels deep.");

describe("POST /tasks with parent_id", () => {
  test("creates a Subtask under an existing parent", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const parent = await tasks.create("Plan trip");

      const { data, response } = await api.POST("/tasks", {
        body: { title: "Book flights", parent_id: parent },
      });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ title: "Book flights", parent_id: parent });
      expect((await tasks.get(parent)).data).toMatchObject({ parent_id: null });
    });
  });

  test("rejects a parent that does not exist", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/tasks", {
        body: { title: "Orphan", parent_id: missing },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(parentProblem(`Task ${missing} does not exist.`));
    });
  });

  test("rejects a deleted parent", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const parent = await tasks.create("Gone");
      await tasks.remove(parent);

      const { error, response } = await api.POST("/tasks", {
        body: { title: "Orphan", parent_id: parent },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(parentProblem(`Task ${parent} does not exist.`));
    });
  });
});

describe("moving a Task", () => {
  test("moves a Task with its Subtasks under another parent", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [root, subtask] = await tasks.chain(2);
      const other = await tasks.create("Other");

      const { data, response } = await tasks.move(root!, other);

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ id: root, parent_id: other });
      expect((await tasks.get(subtask!)).data).toMatchObject({ parent_id: root });
    });
  });

  test("moves a Subtask to the top level with null", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [, subtask] = await tasks.chain(2);

      const { data, response } = await tasks.move(subtask!, null);

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ parent_id: null });
    });
  });

  test("keeps the parent when the body has no parent_id", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [root, subtask] = await tasks.chain(2);

      const { data } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: subtask! } },
        body: { title: "Renamed" },
      });

      expect(data).toMatchObject({ title: "Renamed", parent_id: root });
    });
  });

  test.each([
    ["itself", 0],
    ["its Subtask", 1],
    ["a deeper Subtask", 2],
  ])("rejects moving a Task under %s as a cycle", async (_, depth) => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const ids = await tasks.chain(3);

      const { error, response } = await tasks.move(ids[0]!, ids[depth]!);

      expect(response.status).toBe(422);
      expect(error).toEqual(cycle);
    });
  });

  test("allows the fourth level and rejects the fifth", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const ids = await tasks.chain(4);

      const { error, response } = await api.POST("/tasks", {
        body: { title: "Level 5", parent_id: ids[3] },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(tooDeep);
    });
  });

  test("rejects a move whose Subtasks would pass the fourth level", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [, second] = await tasks.chain(2);
      const [branch] = await tasks.chain(3);

      const { error, response } = await tasks.move(branch!, second!);

      expect(response.status).toBe(422);
      expect(error).toEqual(tooDeep);
    });
  });

  test("allows a move that fills exactly four levels", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [first] = await tasks.chain(1);
      const [branch] = await tasks.chain(3);

      const { response } = await tasks.move(branch!, first!);

      expect(response.status).toBe(200);
    });
  });

  test("reports a cycle before the depth", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const ids = await tasks.chain(4);

      const { error } = await tasks.move(ids[0]!, ids[3]!);

      expect(error).toEqual(cycle);
    });
  });

  test("rejects a deleted parent", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const task = await tasks.create("Task");
      const gone = await tasks.create("Gone");
      await tasks.remove(gone);

      const { error, response } = await tasks.move(task, gone);

      expect(response.status).toBe(422);
      expect(error).toEqual(parentProblem(`Task ${gone} does not exist.`));
    });
  });

  test("returns 404 for a missing Task before checking the parent", async () => {
    await withServer(async ({ api }) => {
      const { response } = await taskClient(api).move(missing, missing);

      expect(response.status).toBe(404);
    });
  });

  test("checks every field before the parent", async () => {
    await withServer(async ({ api }) => {
      const task = await taskClient(api).create("Task");

      const { error, response } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: task } },
        body: { title: "", parent_id: missing },
      });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({ errors: [{ pointer: "#/title" }] });
    });
  });

  test("keeps updated_at of the old parent, the new parent, and the moved Subtasks", async () => {
    await withServer(async ({ api, sql }) => {
      const tasks = taskClient(api);
      const [oldParent, moved, nestedSubtask] = await tasks.chain(3);
      const newParent = await tasks.create("New parent");
      await sql`UPDATE tasks SET updated_at = ${PAST}`;

      const { data, response } = await tasks.move(moved!, newParent);

      expect(response.status).toBe(200);
      expect(data!.updated_at).not.toBe(PAST_JSON);
      for (const id of [oldParent!, nestedSubtask!, newParent]) {
        expect((await tasks.get(id)).data!.updated_at).toBe(PAST_JSON);
      }
    });
  });
});

describe("PUT /tasks/:id with parent_id", () => {
  test("detects a cycle when the IDs differ only in letter case", async () => {
    await withServer(async ({ api }) => {
      const [root, subtask] = await taskClient(api).chain(2);

      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id: root!.toUpperCase() } },
        body: { title: "Loop", parent_id: subtask },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(cycle);
    });
  });

  test("moves a Subtask replaced without parent_id to the top level", async () => {
    await withServer(async ({ api }) => {
      const [, subtask] = await taskClient(api).chain(2);

      const { data, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id: subtask! } },
        body: { title: "Replaced" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ parent_id: null });
    });
  });

  test("creates a Subtask with a client ID", async () => {
    await withServer(async ({ api }) => {
      const parent = await taskClient(api).create("Parent");
      const id = Bun.randomUUIDv7();

      const { data, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Subtask", parent_id: parent },
      });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ id, parent_id: parent });
    });
  });

  test("rejects a Task created with its own ID as the parent as a cycle", async () => {
    await withServer(async ({ api }) => {
      const id = Bun.randomUUIDv7();

      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Loop", parent_id: id },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(cycle);
    });
  });

  test("validates the depth of the replaced Task with its Subtasks", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [, , third] = await tasks.chain(3);
      const [branch] = await tasks.chain(2);

      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id: branch! } },
        body: { title: "Branch", parent_id: third },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(tooDeep);
    });
  });

  test("returns 409 for a deleted Task before checking the parent", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const gone = await tasks.create("Gone");
      await tasks.remove(gone);

      const { response } = await api.PUT("/tasks/{id}", {
        params: { path: { id: gone } },
        body: { title: "Back", parent_id: missing },
      });

      expect(response.status).toBe(409);
    });
  });
});

describe("DELETE /tasks/:id with Subtasks", () => {
  test("deletes the whole subtree", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [root, subtask, nestedSubtask] = await tasks.chain(3);
      const sibling = await tasks.create("Sibling");

      expect((await tasks.remove(root!)).response.status).toBe(204);

      const { data: remaining } = await api.GET("/tasks");
      expect(remaining!.map((task) => task.id)).toEqual([sibling]);
      for (const id of [subtask!, nestedSubtask!]) {
        expect((await tasks.get(id)).response.status).toBe(404);
        expect((await tasks.remove(id)).response.status).toBe(404);
        const { response } = await api.PUT("/tasks/{id}", {
          params: { path: { id } },
          body: { title: "Back" },
        });
        expect(response.status).toBe(409);
        const { error } = await api.POST("/tasks", { body: { title: "New", parent_id: id } });
        expect(error).toEqual(parentProblem(`Task ${id} does not exist.`));
      }
    });
  });

  test("keeps updated_at of the parent when a Subtask is created or deleted", async () => {
    await withServer(async ({ api, sql }) => {
      const tasks = taskClient(api);
      const parent = await tasks.create("Parent");
      await sql`UPDATE tasks SET updated_at = ${PAST}`;

      const subtask = await tasks.create("Subtask", parent);
      await tasks.remove(subtask);

      expect((await tasks.get(parent)).data!.updated_at).toBe(PAST_JSON);
    });
  });
});

describe("Subtask status", () => {
  test("completing or reopening a parent keeps the status of its Subtasks", async () => {
    await withServer(async ({ api }) => {
      const tasks = taskClient(api);
      const [parent, subtask] = await tasks.chain(2);
      const byParent = { params: { path: { id: parent! } } };

      await api.PATCH("/tasks/{id}", { ...byParent, body: { status: "done" } });
      expect((await tasks.get(subtask!)).data).toMatchObject({ status: "todo" });

      await api.PATCH("/tasks/{id}", { ...byParent, body: { status: "todo" } });
      await api.PATCH("/tasks/{id}", {
        params: { path: { id: subtask! } },
        body: { status: "done" },
      });
      await api.PATCH("/tasks/{id}", { ...byParent, body: { status: "doing" } });
      expect((await tasks.get(subtask!)).data).toMatchObject({ status: "done" });
    });
  });
});

describe("concurrent tree writes", () => {
  const ROUNDS = 20;

  test("two reciprocal moves cannot both succeed", async () => {
    await withPooledServer(async ({ api }) => {
      const tasks = taskClient(api);
      for (let round = 0; round < ROUNDS; round++) {
        const a = await tasks.create("A");
        const b = await tasks.create("B");

        const results = await Promise.all([tasks.move(a, b), tasks.move(b, a)]);

        expect(results.map(({ response }) => response.status).sort()).toEqual([200, 422]);
        expect(results.find(({ error }) => error)!.error).toEqual(cycle);
        const parents = await Promise.all([a, b].map(async (id) => (await tasks.get(id)).data!));
        expect(parents.filter((task) => task.parent_id === null)).toHaveLength(1);
      }
    });
  });

  test("a move that waited for the tree keeps updated_at after a concurrent edit", async () => {
    await withPooledServer(async ({ api, sql }) => {
      const tasks = taskClient(api);
      const task = await tasks.create("Task");
      const parent = await tasks.create("Parent");
      using holder = await sql.reserve();
      await holder`BEGIN`;
      await lockTree(drizzle({ client: holder }));

      const move = tasks.move(task, parent);
      while (
        (await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`).length === 0
      ) {
        await Bun.sleep(5);
      }
      const { data: edited } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: task } },
        body: { title: "Edited" },
      });
      await holder`COMMIT`;
      const { data: moved } = await move;

      expect(Date.parse(moved!.updated_at)).toBeGreaterThanOrEqual(Date.parse(edited!.updated_at));
    });
  });

  test("a Subtask created while its parent is deleted never outlives the parent", async () => {
    await withPooledServer(async ({ api }) => {
      const tasks = taskClient(api);
      for (let round = 0; round < ROUNDS; round++) {
        const parent = await tasks.create("Parent");

        const [created, deleted] = await Promise.all([
          api.POST("/tasks", { body: { title: "Subtask", parent_id: parent } }),
          tasks.remove(parent),
        ]);

        expect(deleted.response.status).toBe(204);
        if (created.data) {
          expect((await tasks.get(created.data.id)).response.status).toBe(404);
        } else {
          expect(created.error).toEqual(parentProblem(`Task ${parent} does not exist.`));
        }
      }
    });
  });
});
