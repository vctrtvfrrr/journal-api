import type { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { type TestServer, contractVersion, errorPointers, withServer } from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";

const id = "00000000-0000-7000-8000-000000000001";
const notebookId = "00000000-0000-7000-8000-0000000000d1";
const otherNotebookId = "00000000-0000-7000-8000-0000000000d2";
const timeline = { params: { query: { notebook: notebookId } } };
const byId = { params: { path: { id } } };

function withNotebook(run: (server: TestServer) => Promise<void>) {
  return withServer(async (server) => {
    await server.sql`
      INSERT INTO notebooks (id, name) VALUES (${notebookId}, 'Diário'), (${otherNotebookId}, 'Plantas')
    `;
    await run(server);
  });
}

function insertNote(
  sql: SQL,
  note: {
    id: string;
    date: string;
    precision: string;
    createdAt?: string;
    deleted?: boolean;
    notebookId?: string;
  },
) {
  return sql`
    INSERT INTO notes (id, notebook_id, content, date, date_precision, created_at, updated_at, deleted_at)
    VALUES (
      ${note.id}, ${note.notebookId ?? notebookId}, ${`Note ${note.id.slice(-2)}`}, ${note.date}, ${note.precision}::note_date_precision,
      ${note.createdAt ?? "2026-01-01T10:00:00Z"}, ${note.createdAt ?? "2026-01-01T10:00:00Z"},
      ${note.deleted ? new Date() : null}
    )
  `;
}

function noteId(index: number) {
  return `00000000-0000-7000-8000-${String(index).padStart(12, "0")}`;
}

function localNow() {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return {
    year: String(now.getFullYear()),
    hour: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}`,
  };
}

function nextPage(response: Response) {
  const link = response.headers.get("link");
  if (!link) return null;
  const path = /^<([^>]+)>; rel="next"$/.exec(link)?.[1];
  if (!path) return null;
  const next = new URL(path, "http://localhost");
  expect(next.pathname).toBe("/notes");
  const query = Object.fromEntries(next.searchParams) as { notebook: string; cursor?: string };
  return { params: { query } };
}

describe("GET /notes", () => {
  test("returns an empty array without a next link when there are no notes", async () => {
    await withNotebook(async ({ api }) => {
      const { data, response } = await api.GET("/notes", timeline);

      expect(response.status).toBe(200);
      expect(data).toEqual([]);
      expect(response.headers.get("link")).toBeNull();
    });
  });

  test("lists the timeline newest first, with coarse dates at the start of their period", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id: noteId(1), date: "2026-01-01 00:00", precision: "year" });
      await insertNote(sql, { id: noteId(2), date: "2026-05-01 00:00", precision: "month" });
      await insertNote(sql, { id: noteId(3), date: "2026-05-10 10:30", precision: "minute" });
      await insertNote(sql, { id: noteId(4), date: "2026-08-01 00:00", precision: "month" });
      await insertNote(sql, { id: noteId(5), date: "2026-08-04 00:00", precision: "day" });
      await insertNote(sql, { id: noteId(6), date: "2026-08-01 00:00", precision: "minute" });
      await insertNote(sql, {
        id: noteId(7),
        date: "2026-08-04 00:00",
        precision: "day",
        createdAt: "2026-01-02T10:00:00Z",
      });
      await insertNote(sql, {
        id: noteId(8),
        date: "2026-09-01",
        precision: "day",
        deleted: true,
      });
      await insertNote(sql, {
        id: noteId(9),
        date: "2026-10-01",
        precision: "day",
        notebookId: otherNotebookId,
      });

      const { data: listed, response } = await api.GET("/notes", timeline);

      expect(response.status).toBe(200);
      expect(listed!.map((note) => note.date)).toEqual([
        "2026-08-04",
        "2026-08-04",
        "2026-08-01T00:00",
        "2026-08",
        "2026-05-10T10:30",
        "2026-05",
        "2026",
      ]);
      expect(listed!.map((note) => note.id)).toEqual(
        [7, 5, 6, 4, 3, 2, 1].map((index) => noteId(index)),
      );
      expect(listed![0]).toEqual({
        id: noteId(7),
        notebook_id: notebookId,
        content: "Note 07",
        date: "2026-08-04",
        created_at: "2026-01-02T10:00:00.000Z",
        updated_at: "2026-01-02T10:00:00.000Z",
      });
    });
  });

  test("pages through 50 notes at a time with a next link", async () => {
    await withNotebook(async ({ api, sql }) => {
      for (let index = 1; index <= 120; index++) {
        await insertNote(sql, { id: noteId(index), date: "2026-03-15", precision: "day" });
      }

      const seen: string[] = [];
      const pageSizes: number[] = [];
      let page: ReturnType<typeof nextPage> = timeline;
      while (page) {
        const { data, response } = await api.GET("/notes", page);
        expect(response.status).toBe(200);
        pageSizes.push(data!.length);
        seen.push(...data!.map((note) => note.id));
        page = nextPage(response);
      }

      expect(pageSizes).toEqual([50, 50, 20]);
      expect(seen).toEqual(Array.from({ length: 120 }, (_, index) => noteId(120 - index)));
    });
  });

  test("keeps the next page stable when the last note of a page is deleted", async () => {
    await withNotebook(async ({ api, sql }) => {
      for (let index = 1; index <= 51; index++) {
        await insertNote(sql, { id: noteId(index), date: "2026-03-15", precision: "day" });
      }

      const first = await api.GET("/notes", timeline);
      await api.DELETE("/notes/{id}", { params: { path: { id: first.data!.at(-1)!.id } } });

      const second = await api.GET("/notes", nextPage(first.response)!);
      expect(second.data!.map((note) => note.id)).toEqual([noteId(1)]);
      expect(nextPage(second.response)).toBeNull();
    });
  });

  test("omits the next link when the notes fill exactly one page", async () => {
    await withNotebook(async ({ api, sql }) => {
      for (let index = 1; index <= 50; index++) {
        await insertNote(sql, { id: noteId(index), date: "2026-03-15", precision: "day" });
      }

      const { data, response } = await api.GET("/notes", timeline);

      expect(data!.length).toBe(50);
      expect(response.headers.get("link")).toBeNull();
    });
  });

  test.each([
    ["missing", {}, 400, "The notebook query parameter must be a Notebook UUIDv7."],
    [
      "not a UUID",
      { notebook: "diario" },
      400,
      "The notebook query parameter must be a Notebook UUIDv7.",
    ],
    ["an unknown notebook", { notebook: id }, 404, `Notebook ${id} does not exist.`],
  ])("rejects a notebook filter that is %s", async (_, query, status, detail) => {
    await withNotebook(async ({ api }) => {
      const { error, response } = await api.GET("/notes", { params: { query: query as never } });

      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toMatchObject({ detail });
    });
  });

  test("returns 404 for an archived notebook", async () => {
    await withNotebook(async ({ api, sql }) => {
      await sql`UPDATE notebooks SET deleted_at = now() WHERE id = ${notebookId}`;

      const { response } = await api.GET("/notes", timeline);

      expect(response.status).toBe(404);
    });
  });

  test.each([
    ["not base64url JSON", "%%%"],
    ["a JSON value that is not a cursor", Buffer.from('{"a":1}').toString("base64url")],
    [
      "an impossible date",
      Buffer.from(JSON.stringify(["2026-02-30", "2026-01-01T10:00:00.000000Z", id])).toString(
        "base64url",
      ),
    ],
    [
      "an impossible creation instant",
      Buffer.from(JSON.stringify(["2026-02", "2026-13-01T10:00:00.000000Z", id])).toString(
        "base64url",
      ),
    ],
  ])("returns 400 for a cursor that is %s", async (_, cursor) => {
    await withNotebook(async ({ api }) => {
      const { error, response } = await api.GET("/notes", {
        params: { query: { notebook: notebookId, cursor } },
      });

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(error).toMatchObject({ detail: "The cursor is invalid." });
    });
  });
});

describe("GET /notes/:id", () => {
  test("returns the note", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18 15:00", precision: "hour" });

      const { data, response } = await api.GET("/notes/{id}", byId);

      expect(response.status).toBe(200);
      expect(data).toEqual({
        id,
        notebook_id: notebookId,
        content: "Note 01",
        date: "2025-07-18T15",
        created_at: "2026-01-01T10:00:00.000Z",
        updated_at: "2026-01-01T10:00:00.000Z",
      });
    });
  });

  test("returns 404 when the note does not exist or was deleted", async () => {
    await withNotebook(async ({ api, sql }) => {
      const deleted = noteId(2);
      await insertNote(sql, {
        id: deleted,
        date: "2025-07-18",
        precision: "day",
        deleted: true,
      });

      for (const missing of [id, deleted]) {
        const { error, response } = await api.GET("/notes/{id}", {
          params: { path: { id: missing } },
        });
        expect(response.status).toBe(404);
        expect(error).toMatchObject({ detail: `Note ${missing} does not exist.` });
      }
    });
  });

  test("returns 400 when the ID is not a UUID", async () => {
    await withNotebook(async ({ api }) => {
      const { error, response } = await api.GET("/notes/{id}", { params: { path: { id: "abc" } } });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({ detail: "Note ID must be a UUIDv7." });
    });
  });
});

describe("POST /notes", () => {
  test("creates a note with a server-generated UUIDv7 and returns its location", async () => {
    await withNotebook(async ({ api }) => {
      const { data: note, response } = await api.POST("/notes", {
        body: {
          notebook_id: notebookId,
          content: "  Lunch with **Ana**  ",
          date: "2025-07-18T12:35",
        },
      });

      expect(response.status).toBe(201);
      expect(note).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        notebook_id: notebookId,
        content: "Lunch with **Ana**",
        date: "2025-07-18T12:35",
        created_at: expect.any(String),
        updated_at: note!.created_at,
      });
      expect(response.headers.get("location")).toBe(`/notes/${note!.id}`);
      const { data: stored } = await api.GET("/notes/{id}", {
        params: { path: { id: note!.id } },
      });
      expect(stored).toEqual(note!);
    });
  });

  test.each(["2025", "2025-07", "2025-07-18", "2025-07-18T15", "2025-07-18T15:35", "0001-01-01"])(
    "accepts and returns the date %s unchanged",
    async (date) => {
      await withNotebook(async ({ api }) => {
        const { data, response } = await api.POST("/notes", {
          body: { notebook_id: notebookId, content: "Ok", date },
        });

        expect(response.status).toBe(201);
        expect(data).toMatchObject({ date });
      });
    },
  );

  test("stores the date truncated to the start of its period", async () => {
    await withNotebook(async ({ api, sql }) => {
      const { data: note } = await api.POST("/notes", {
        body: { notebook_id: notebookId, content: "Ok", date: "2024-02" },
      });

      const [row] = await sql`
        SELECT date::text AS date, date_precision::text AS precision FROM notes WHERE id = ${note!.id}
      `;
      expect(row).toEqual({ date: "2024-02-01 00:00:00", precision: "month" });
    });
  });

  test("accepts the current year and hour, which started in the past", async () => {
    await withNotebook(async ({ api }) => {
      const now = localNow();

      for (const date of [now.year, now.hour]) {
        const { response } = await api.POST("/notes", {
          body: { notebook_id: notebookId, content: "Ok", date },
        });
        expect(response.status).toBe(201);
      }
    });
  });

  test.each([
    ["a missing date", { content: "Ok" }, ["#/date"]],
    ["a null date", { content: "Ok", date: null }, ["#/date"]],
    ["a missing content", { date: "2025" }, ["#/content"]],
    ["a blank content", { content: " \u0085 ", date: "2025" }, ["#/content"]],
    [
      "a content over 10,000 characters",
      { content: "a".repeat(10_001), date: "2025" },
      ["#/content"],
    ],
    ["a future date", { content: "Ok", date: "2999" }, ["#/date"]],
    ["a date with a space separator", { content: "Ok", date: "2025-07-18 15:35" }, ["#/date"]],
    ["a date with seconds", { content: "Ok", date: "2025-07-18T15:35:00" }, ["#/date"]],
    ["a date with a time zone", { content: "Ok", date: "2025-07-18T15:35Z" }, ["#/date"]],
    ["a date without zero padding", { content: "Ok", date: "2025-7-18" }, ["#/date"]],
    ["a two-digit year", { content: "Ok", date: "25" }, ["#/date"]],
    ["the year zero", { content: "Ok", date: "0000" }, ["#/date"]],
    ["an impossible day", { content: "Ok", date: "2025-02-29" }, ["#/date"]],
    ["an impossible month", { content: "Ok", date: "2025-13" }, ["#/date"]],
    ["an impossible hour", { content: "Ok", date: "2025-07-18T24" }, ["#/date"]],
    ["an impossible minute", { content: "Ok", date: "2025-07-18T23:60" }, ["#/date"]],
    ["a numeric date", { content: "Ok", date: 2025 }, ["#/date"]],
    ["a client ID", { id, content: "Ok", date: "2025" }, ["#/id"]],
    [
      "a split precision field",
      { content: "Ok", date: "2025", date_precision: "year" },
      ["#/date_precision"],
    ],
  ])("rejects %s", async (_, body, pointers) => {
    await withNotebook(async ({ api }) => {
      const { error, response } = await api.POST("/notes", {
        body: { notebook_id: notebookId, ...body } as never,
      });

      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(errorPointers(error)).toEqual(pointers);
    });
  });

  test.each([
    ["an unknown notebook", { notebook_id: id }],
    ["a notebook ID that is not a UUID", { notebook_id: "diario" }],
    ["a missing notebook", { notebook_id: undefined }],
  ])("rejects %s", async (_, notebook) => {
    await withNotebook(async ({ api }) => {
      const { error, response } = await api.POST("/notes", {
        body: { content: "Ok", date: "2025", ...notebook } as never,
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/notebook_id"]);
    });
  });

  test("rejects an archived notebook", async () => {
    await withNotebook(async ({ api, sql }) => {
      await sql`UPDATE notebooks SET deleted_at = now() WHERE id = ${otherNotebookId}`;

      const { error, response } = await api.POST("/notes", {
        body: { notebook_id: otherNotebookId, content: "Ok", date: "2025" },
      });

      expect(response.status).toBe(400);
      expect(error).toMatchObject({
        errors: [{ pointer: "#/notebook_id", detail: "Must be an active notebook." }],
      });
    });
  });

  test("accepts a leap day", async () => {
    await withNotebook(async ({ api }) => {
      const { response } = await api.POST("/notes", {
        body: { notebook_id: notebookId, content: "Ok", date: "2024-02-29" },
      });

      expect(response.status).toBe(201);
    });
  });

  test("returns 415 when the body is not JSON", async () => {
    await withNotebook(async ({ login, url }) => {
      const { token } = await login();
      const response = await fetch(url("/notes"), {
        method: "POST",
        headers: {
          ...contractVersion,
          authorization: `Bearer ${token}`,
          "content-type": "text/plain",
        },
        body: JSON.stringify({ content: "Ok", date: "2025" }),
      });
      await expectContractResponse("POST", "/notes", response.clone());

      expect(response.status).toBe(415);
    });
  });
});

describe("PUT /notes/:id", () => {
  test("creates the note under the client ID and returns its location", async () => {
    await withNotebook(async ({ api }) => {
      const { data, response } = await api.PUT("/notes/{id}", {
        ...byId,
        body: { notebook_id: notebookId, content: "Offline note", date: "2025-07" },
      });

      expect(response.status).toBe(201);
      expect(response.headers.get("location")).toBe(`/notes/${id}`);
      expect(data).toMatchObject({ id, content: "Offline note", date: "2025-07" });
    });
  });

  test("replaces an existing note, keeping created_at", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18 15:35", precision: "minute" });

      const { data: note, response } = await api.PUT("/notes/{id}", {
        ...byId,
        body: { notebook_id: otherNotebookId, content: "New", date: "2024" },
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(note).toMatchObject({
        id,
        notebook_id: otherNotebookId,
        content: "New",
        date: "2024",
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(note!.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("rejects keeping a note in its archived notebook", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day" });
      await sql`UPDATE notebooks SET deleted_at = now() WHERE id = ${notebookId}`;

      const { error, response } = await api.PUT("/notes/{id}", {
        ...byId,
        body: { notebook_id: notebookId, content: "Edited", date: "2025" },
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/notebook_id"]);
    });
  });

  test("returns 409 when the ID belongs to a deleted note", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day", deleted: true });

      const { error, response } = await api.PUT("/notes/{id}", {
        ...byId,
        body: { notebook_id: notebookId, content: "Back", date: "2025" },
      });

      expect(response.status).toBe(409);
      expect(error).toMatchObject({ detail: `Note ${id} was deleted.` });
    });
  });

  test("requires the notebook, content, and date", async () => {
    await withNotebook(async ({ api }) => {
      const { error, response } = await api.PUT("/notes/{id}", {
        ...byId,
        body: { content: null } as never,
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error).sort()).toEqual(["#/content", "#/date", "#/notebook_id"]);
    });
  });
});

describe("PATCH /notes/:id", () => {
  test("changes only the date, including its precision, and refreshes updated_at", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18 15:35", precision: "minute" });

      const { data: note, response } = await api.PATCH("/notes/{id}", {
        ...byId,
        body: { date: "2025-07" },
      });

      expect(response.status).toBe(200);
      expect(note).toMatchObject({ id, content: "Note 01", date: "2025-07" });
      expect(note!.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("changes only the content", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18 15:00", precision: "hour" });

      const { data } = await api.PATCH("/notes/{id}", { ...byId, body: { content: "Edited" } });

      expect(data).toMatchObject({ content: "Edited", date: "2025-07-18T15" });
    });
  });

  test("moves the note to another notebook", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day" });

      const { data } = await api.PATCH("/notes/{id}", {
        ...byId,
        body: { notebook_id: otherNotebookId },
      });

      expect(data).toMatchObject({ notebook_id: otherNotebookId });
      expect((await api.GET("/notes", timeline)).data).toEqual([]);
      const other = await api.GET("/notes", {
        params: { query: { notebook: otherNotebookId } },
      });
      expect(other.data!.map((note) => note.id)).toEqual([id]);
    });
  });

  test("rejects moving the note to an unknown notebook", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day" });

      const { error, response } = await api.PATCH("/notes/{id}", {
        ...byId,
        body: { notebook_id: noteId(99) },
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/notebook_id"]);
    });
  });

  test("returns the note unchanged for an empty body", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day" });

      const { data, response } = await api.PATCH("/notes/{id}", {
        ...byId,
        body: { content: null },
      });

      expect(response.status).toBe(200);
      expect(data).toMatchObject({ updated_at: "2026-01-01T10:00:00.000Z" });
    });
  });

  test("rejects a future date", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day" });

      const { error, response } = await api.PATCH("/notes/{id}", {
        ...byId,
        body: { date: "2999-01" },
      });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(["#/date"]);
    });
  });

  test("returns 404 when the note does not exist", async () => {
    await withNotebook(async ({ api }) => {
      const { response } = await api.PATCH("/notes/{id}", {
        ...byId,
        body: { content: "Edited" },
      });

      expect(response.status).toBe(404);
    });
  });
});

describe("DELETE /notes/:id", () => {
  test("deletes the note, which then disappears from every endpoint", async () => {
    await withNotebook(async ({ api, sql }) => {
      await insertNote(sql, { id, date: "2025-07-18", precision: "day" });

      const { response } = await api.DELETE("/notes/{id}", byId);

      expect(response.status).toBe(204);
      expect((await api.GET("/notes/{id}", byId)).response.status).toBe(404);
      expect((await api.GET("/notes", timeline)).data).toEqual([]);
      expect((await api.DELETE("/notes/{id}", byId)).response.status).toBe(404);
    });
  });
});

describe("notes table constraints", () => {
  test("rejects a date that is not truncated to its precision", async () => {
    await withNotebook(async ({ sql }) => {
      await sql`SAVEPOINT before_insert`;
      const insert = insertNote(sql, { id, date: "2025-07-18 15:35", precision: "day" });

      await expect(insert).rejects.toThrow(/notes_date_truncated/);
      await sql`ROLLBACK TO SAVEPOINT before_insert`;
    });
  });
});
