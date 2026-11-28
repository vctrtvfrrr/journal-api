import { describe, expect, test } from "bun:test";
import type { ContractClient } from "../../../test/contract";
import { withServer } from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";
import { contractVersion } from "../../../test/api";

const INBOX = "00000000-0000-7000-8000-000000000001";

function client(api: ContractClient) {
  return {
    async project(name: string) {
      const { data } = await api.POST("/projects", { body: { name } });
      return data!.id;
    },
    async task(
      title: string,
      body: {
        parent_id?: string;
        project_id?: string;
        date?: string;
        status?: "todo" | "doing" | "done";
      } = {},
    ) {
      const { data, error } = await api.POST("/tasks", { body: { title, ...body } });
      if (!data) throw new Error(`Could not create ${title}: ${JSON.stringify(error)}`);
      return data.id;
    },
    async titles(query: string) {
      const { data, response } = await api.GET("/tasks", {
        params: { query: Object.fromEntries(new URLSearchParams(query)) as never },
        querySerializer: () => query,
      });
      expect(response.status).toBe(200);
      return data!.map((task) => task.title).toSorted();
    },
  };
}

describe("GET /tasks filters", () => {
  test("project returns only the Tasks of that Project", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      await c.task("Paint", { project_id: house });
      await c.task("Buy milk");

      expect(await c.titles(`project=${house}`)).toEqual(["Paint"]);
      expect(await c.titles(`project=${INBOX}`)).toEqual(["Buy milk"]);
    });
  });

  test("project of a deleted Project returns 404, while no filter keeps its Tasks", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      await c.task("Paint", { project_id: house });
      await api.DELETE("/projects/{id}", { params: { path: { id: house } } });

      const { error, response } = await api.GET("/tasks", {
        params: { query: { project: house } },
      });

      expect(response.status).toBe(404);
      expect(error).toMatchObject({ detail: `Project ${house} does not exist.` });
      expect(await c.titles("")).toEqual(["Paint"]);
    });
  });

  test("repeated status values combine with OR", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      await c.task("Todo", { status: "todo" });
      await c.task("Doing", { status: "doing" });
      await c.task("Done", { status: "done" });

      expect(await c.titles("status=todo&status=doing")).toEqual(["Doing", "Todo"]);
      expect(await c.titles("status=done")).toEqual(["Done"]);
    });
  });

  test("matches Tasks whose period overlaps the range", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      await c.task("Year", { date: "2026" });
      await c.task("Month", { date: "2026-11" });
      await c.task("Last minute", { date: "2026-11-28T23:59" });
      await c.task("Day", { date: "2026-11-28" });
      await c.task("Next day", { date: "2026-11-29" });
      await c.task("Day before", { date: "2026-11-27T23" });
      await c.task("No date");

      expect(await c.titles("from=2026-11-28&to=2026-11-28")).toEqual([
        "Day",
        "Last minute",
        "Month",
        "Year",
      ]);
      expect(await c.titles("from=2026-12")).toEqual(["Year"]);
      expect(await c.titles("to=2026-11-27")).toEqual(["Day before", "Month", "Year"]);
    });
  });

  test("combines filters with AND, as in the contract example", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      await c.task("Match", { date: "2026-11-20", status: "doing" });
      await c.task("Done", { date: "2026-11-20", status: "done" });
      await c.task("Later", { date: "2026-12-01", status: "todo" });
      await c.task("Other Project", { date: "2026-11-20", project_id: house });

      expect(await c.titles(`project=${INBOX}&to=2026-11-28&status=todo&status=doing`)).toEqual([
        "Match",
      ]);
    });
  });

  test("leaves out a matching Subtask whose top-level Task does not match", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const parent = await c.task("Paint the fence", { date: "2026-12-20", status: "done" });
      await c.task("Buy paint", { parent_id: parent, date: "2026-12-05", status: "todo" });

      expect(await c.titles("from=2026-12-05&to=2026-12-05")).toEqual([]);
      expect(await c.titles("status=todo")).toEqual([]);
    });
  });

  test("returns a matching top-level Task with its whole tree, whatever the Subtasks' date and status", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const root = await c.task("Paint the fence", { date: "2026-12-05", status: "todo" });
      const child = await c.task("Buy paint", {
        parent_id: root,
        date: "2026-12-01",
        status: "done",
      });
      const grandchild = await c.task("Pick color", { parent_id: child });
      await c.task("Choose shop", { parent_id: grandchild, date: "2030", status: "doing" });
      await c.task("Other", { date: "2026-12-05", status: "done" });

      expect(await c.titles("from=2026-12-05&to=2026-12-05&status=todo")).toEqual([
        "Buy paint",
        "Choose shop",
        "Paint the fence",
        "Pick color",
      ]);
    });
  });

  test("never returns a deleted Subtask of a matching tree", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const root = await c.task("Paint the fence", { status: "todo" });
      const child = await c.task("Buy paint", { parent_id: root });
      await api.DELETE("/tasks/{id}", { params: { path: { id: child } } });

      expect(await c.titles("status=todo")).toEqual(["Paint the fence"]);
    });
  });

  test("filters whole trees by project", async () => {
    await withServer(async ({ api }) => {
      const c = client(api);
      const house = await c.project("House");
      const root = await c.task("Paint the fence", { project_id: house, status: "todo" });
      await c.task("Buy paint", { parent_id: root, status: "done" });

      expect(await c.titles(`project=${house}`)).toEqual(["Buy paint", "Paint the fence"]);
      expect(await c.titles(`project=${house}&status=todo`)).toEqual([
        "Buy paint",
        "Paint the fence",
      ]);
    });
  });

  test.each([
    ["project=abc", "The project query parameter must be a Project UUIDv7."],
    [`project=${INBOX}&project=${INBOX}`, "The project query parameter must not be repeated."],
    ["from=2026&from=2027", "The from query parameter must not be repeated."],
    ["to=2026&to=2027", "The to query parameter must not be repeated."],
    ["status=late", "The status query parameter must be todo, doing or done."],
    ["status=", "The status query parameter must be todo, doing or done."],
    [
      "to=2026-13",
      "The to query parameter must be a Partial Date that exists, such as 2026-11-28.",
    ],
    ["from=2026-12&to=2026-11", "The from query parameter must not start after the end of to."],
  ])("rejects %s with 400", async (query, detail) => {
    await withServer(async ({ login, url }) => {
      const { token } = await login("Phone");
      const response = await fetch(url(`/tasks?${query}`), {
        headers: { ...contractVersion, authorization: `Bearer ${token}` },
      });

      await expectContractResponse("GET", "/tasks", response.clone());
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ detail });
    });
  });

  test("checks the query before the Project", async () => {
    await withServer(async ({ login, url }) => {
      const { token } = await login("Phone");
      const missing = "0190f3a4-0000-7000-8000-0000000b0a99";
      const response = await fetch(url(`/tasks?project=${missing}&status=late`), {
        headers: { ...contractVersion, authorization: `Bearer ${token}` },
      });

      await expectContractResponse("GET", "/tasks", response.clone());
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        detail: "The status query parameter must be todo, doing or done.",
      });
    });
  });
});
