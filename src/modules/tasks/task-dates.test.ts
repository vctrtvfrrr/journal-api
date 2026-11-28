import { describe, expect, test } from "bun:test";
import { errorPointers, withServer } from "../../../test/api";

const id = "0190f3a2-7c1e-7b3d-9a4f-2c8e5d6b1a91";

describe("Task date", () => {
  test("is null when the Task has none", async () => {
    await withServer(async ({ api }) => {
      const { data } = await api.POST("/tasks", { body: { title: "Buy milk" } });

      expect(data).toMatchObject({ date: null });
    });
  });

  test.each([
    "2026",
    "2026-12",
    "2026-12-05",
    "2026-12-05T09",
    "2026-12-05T09:30",
    "1999-01-01",
    "9999-12-31T23:59",
  ])("keeps %s, past or future, as sent", async (date) => {
    await withServer(async ({ api }) => {
      const { data, response } = await api.POST("/tasks", { body: { title: "Paint", date } });

      expect(response.status).toBe(201);
      expect(data).toMatchObject({ date });
      const { data: stored } = await api.GET("/tasks/{id}", { params: { path: { id: data!.id } } });
      expect(stored).toMatchObject({ date });
    });
  });

  test.each(["2026-02-29", "2026-1", "2026-12-05 09:30", "0000", "2026-12-05T24"])(
    "rejects %s",
    async (date) => {
      await withServer(async ({ api }) => {
        const { error, response } = await api.POST("/tasks", { body: { title: "Paint", date } });

        expect(response.status).toBe(400);
        expect(error).toMatchObject({
          errors: [
            {
              pointer: "#/date",
              detail: "Must be a Partial Date that exists, such as 2026-12-05.",
            },
          ],
        });
      });
    },
  );

  test("PATCH with date null clears the date", async () => {
    await withServer(async ({ api }) => {
      const { data: task } = await api.POST("/tasks", {
        body: { title: "Paint", date: "2026-12" },
      });

      const { data } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: task!.id } },
        body: { date: null },
      });

      expect(data).toMatchObject({ date: null });
    });
  });

  test("PATCH of another field keeps the date", async () => {
    await withServer(async ({ api }) => {
      const { data: task } = await api.POST("/tasks", {
        body: { title: "Paint", date: "2026-12" },
      });

      const { data } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: task!.id } },
        body: { status: "done" },
      });

      expect(data).toMatchObject({ status: "done", date: "2026-12" });
    });
  });

  test("PATCH changes the date", async () => {
    await withServer(async ({ api }) => {
      const { data: task } = await api.POST("/tasks", {
        body: { title: "Paint", date: "2026-12" },
      });

      const { data } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: task!.id } },
        body: { date: "2027-01-02T08" },
      });

      expect(data).toMatchObject({ date: "2027-01-02T08" });
    });
  });

  test("PATCH rejects an invalid date", async () => {
    await withServer(async ({ api }) => {
      const { data: task } = await api.POST("/tasks", { body: { title: "Paint" } });

      const { error, response } = await api.PATCH("/tasks/{id}", {
        params: { path: { id: task!.id } },
        body: { date: "2026-13" },
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/date"]);
    });
  });

  test("PUT without date clears the date", async () => {
    await withServer(async ({ api }) => {
      await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Water the plants", date: "2026-11-28T08" },
      });

      const { data, response } = await api.PUT("/tasks/{id}", {
        params: { path: { id } },
        body: { title: "Water the plants" },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ date: null });
    });
  });
});
