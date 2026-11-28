import { describe, expect, test } from "bun:test";
import type { ContractClient } from "../../../test/contract";
import { withPooledServer, withServer } from "../../../test/api";

const INBOX = "00000000-0000-7000-8000-000000000001";
const missing = "0190f3a4-0000-7000-8000-0000000b0a99";
const PAST = "2026-01-01T10:00:00Z";
const PAST_JSON = "2026-01-01T10:00:00.000Z";

function client(api: ContractClient) {
  return {
    async project(name: string) {
      const { data } = await api.POST("/projects", { body: { name } });
      return data!.id;
    },
    async task(title: string, body: { parent_id?: string; project_id?: string } = {}) {
      const { data, error } = await api.POST("/tasks", { body: { title, ...body } });
      if (!data) throw new Error(`Could not create ${title}: ${JSON.stringify(error)}`);
      return data.id;
    },
    async projectOf(id: string) {
      const { data } = await api.GET("/tasks/{id}", { params: { path: { id } } });
      return data!.project_id;
    },
    patch: (id: string, body: { parent_id?: string | null; project_id?: string; title?: string }) =>
      api.PATCH("/tasks/{id}", { params: { path: { id } }, body }),
    deleteProject: (id: string) => api.DELETE("/projects/{id}", { params: { path: { id } } }),
  };
}

function projectProblem(detail: string) {
  return {
    type: "about:blank" as const,
    title: "Unprocessable Content",
    status: 422,
    detail: "The Project cannot be used.",
    errors: [{ pointer: "#/project_id", detail }],
  };
}

const unusable = (id: string) => projectProblem(`Project ${id} does not exist or was deleted.`);
const outsideParent = (id: string) =>
  projectProblem(`A Subtask must be in the Project of its parent, ${id}.`);

describe("POST /tasks with a Project", () => {
  test("puts a top-level Task in the Inbox when project_id is omitted", async () => {
    await withServer(async ({ api }) => {
      const { data } = await api.POST("/tasks", { body: { title: "Buy milk" } });

      expect(data).toMatchObject({ project_id: INBOX });
    });
  });

  test("puts the Task in the given Project", async () => {
    await withServer(async ({ api }) => {
      const house = await client(api).project("House");

      const { data, response } = await api.POST("/tasks", {
        body: { title: "Paint the fence", project_id: house },
      });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ project_id: house });
    });
  });

  test("puts a Subtask in the Project of its parent when project_id is omitted", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint", { project_id: house });

      const { data } = await api.POST("/tasks", {
        body: { title: "Buy paint", parent_id: parent },
      });

      expect(data).toMatchObject({ project_id: house });
    });
  });

  test("accepts a Subtask with the Project of its parent", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint", { project_id: house });

      const { response } = await api.POST("/tasks", {
        body: { title: "Buy paint", parent_id: parent, project_id: house },
      });

      expect(response.status).toBe(201);
    });
  });

  test("rejects a Project that does not exist", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/tasks", {
        body: { title: "Paint", project_id: missing },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(unusable(missing));
    });
  });

  test("rejects a Project that was deleted", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      await c.deleteProject(house);

      const { error, response } = await api.POST("/tasks", {
        body: { title: "Paint", project_id: house },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(unusable(house));
    });
  });

  test("rejects a Subtask in a Project other than its parent's", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint");

      const { error, response } = await api.POST("/tasks", {
        body: { title: "Buy paint", parent_id: parent, project_id: house },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(outsideParent(INBOX));
    });
  });

  test("rejects null as project_id", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.POST("/tasks", {
        body: { title: "Paint", project_id: null } as never,
      });

      expect(response.status).toBe(400);
    });
  });

  test("checks the parent before the Project", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.POST("/tasks", {
        body: { title: "Paint", parent_id: missing, project_id: missing },
      });

      expect(response.status).toBe(422);
      expect(error).toMatchObject({ errors: [{ pointer: "#/parent_id" }] });
    });
  });
});

describe("PATCH /tasks/:id with a Project", () => {
  test("moves a top-level Task and its whole tree, keeping the Subtasks' updated_at", async () => {
    await withServer(async ({ api, sql }) => {
      const c = client(api);
      const house = await c.project("House");
      const root = await c.task("Paint");
      const child = await c.task("Buy paint", { parent_id: root });
      const grandchild = await c.task("Pick color", { parent_id: child });
      await sql`UPDATE tasks SET updated_at = ${PAST} WHERE id IN (${child}, ${grandchild})`;

      const { data, response } = await c.patch(root, { project_id: house });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ project_id: house });
      for (const id of [child, grandchild]) {
        const { data: subtask } = await api.GET("/tasks/{id}", { params: { path: { id } } });
        expect(subtask).toMatchObject({ project_id: house, updated_at: PAST_JSON });
      }
    });
  });

  test("moves the subtree into the Project of the new parent", async () => {
    await withServer(async ({ api, sql }) => {
      const c = client(api);
      const house = await c.project("House");
      const target = await c.task("Renovate", { project_id: house });
      const task = await c.task("Paint");
      const child = await c.task("Buy paint", { parent_id: task });
      await sql`UPDATE tasks SET updated_at = ${PAST} WHERE id = ${child}`;

      const { data } = await c.patch(task, { parent_id: target });

      expect(data).toMatchObject({ parent_id: target, project_id: house });
      const { data: subtask } = await api.GET("/tasks/{id}", { params: { path: { id: child } } });
      expect(subtask).toMatchObject({ project_id: house, updated_at: PAST_JSON });
    });
  });

  test("keeps the Project when a Subtask moves to the top level", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint", { project_id: house });
      const child = await c.task("Buy paint", { parent_id: parent });

      const { data } = await c.patch(child, { parent_id: null });

      expect(data).toMatchObject({ parent_id: null, project_id: house });
    });
  });

  test("moves a Subtask to the top level of another Project", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint");
      const child = await c.task("Buy paint", { parent_id: parent });

      const { data } = await c.patch(child, { parent_id: null, project_id: house });

      expect(data).toMatchObject({ parent_id: null, project_id: house });
    });
  });

  test("rejects a Subtask changing Project on its own", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint");
      const child = await c.task("Buy paint", { parent_id: parent });

      const { error, response } = await c.patch(child, { project_id: house });

      expect(response.status).toBe(422);
      expect(error).toEqual(outsideParent(INBOX));
    });
  });

  test("accepts a Subtask's own Project", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const parent = await c.task("Paint");
      const child = await c.task("Buy paint", { parent_id: parent });

      const { response } = await c.patch(child, { project_id: INBOX });

      expect(response.status).toBe(200);
    });
  });

  test("rejects the deleted Project the Task is already in", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const task = await c.task("Paint", { project_id: house });
      await c.deleteProject(house);

      const { error, response } = await c.patch(task, { project_id: house });

      expect(response.status).toBe(422);
      expect(error).toEqual(unusable(house));
    });
  });

  test("keeps a Task of a deleted Project editable without project_id", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const task = await c.task("Paint", { project_id: house });
      await c.deleteProject(house);

      const { data, response } = await c.patch(task, { title: "Paint white" });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ project_id: house });
    });
  });

  test("returns 404 for an unknown Task before checking the Project", async () => {
    await withServer(async ({ api }) => {
      const { response } = await client(api).patch(missing, { project_id: missing });

      expect(response.status).toBe(404);
    });
  });
});

describe("PUT /tasks/:id with a Project", () => {
  const id = "0190f3a2-7c1e-7b3d-9a4f-2c8e5d6b1a91";

  test("PUT without project_id returns a top-level tree to the Inbox", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Water the plants", project_id: house },
      });
      const child = await c.task("Buy a hose", { parent_id: id });

      const { data, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Water the plants" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ project_id: INBOX });
      expect(await c.projectOf(child)).toBe(INBOX);
    });
  });

  test("keeps a Subtask in the deleted Project of its parent when project_id is omitted", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const parent = await c.task("Paint", { project_id: house });
      await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Buy paint", parent_id: parent },
      });
      await c.deleteProject(house);

      const { data, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Buy white paint", parent_id: parent },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ project_id: house });
    });
  });

  test("returns 409 for a deleted Task before checking the Project", async () => {
    await withServer(async ({ api, sql }) => {
      await sql`INSERT INTO tasks (id, title, deleted_at) VALUES (${id}, 'Old', now())`;

      const { response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "New", project_id: missing },
      });

      expect(response.status).toBe(409);
    });
  });

  test("rejects a Project that does not exist", async () => {
    await withServer(async ({ api }) => {
      const { error, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "New", project_id: missing },
      });

      expect(response.status).toBe(422);
      expect(error).toEqual(unusable(missing));
    });
  });
});

describe("concurrent Project writes", () => {
  const ROUNDS = 20;

  test("a tree moved to another Project while a Subtask is added stays in one Project", async () => {
    await withPooledServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      for (let round = 0; round < ROUNDS; round++) {
        const root = await c.task("Root");
        const child = await c.task("Child", { parent_id: root });

        const [, created] = await Promise.all([
          c.patch(root, { project_id: house }),
          api.POST("/tasks", { body: { title: "Grandchild", parent_id: child } }),
        ]);

        expect(await c.projectOf(created.data!.id)).toBe(house);
      }
    });
  });
});
