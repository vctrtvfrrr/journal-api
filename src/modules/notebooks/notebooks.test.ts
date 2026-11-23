import { describe, expect, test } from "bun:test";
import { errorPointers, request, sendJson, withServer } from "../../../test/api";

interface NotebookBody {
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
}

const id = "00000000-0000-4000-8000-000000000001";

describe("POST /notebooks", () => {
  test("creates a notebook with a server-generated UUIDv7 and returns its location", async () => {
    await withServer(async (api) => {
      const response = await sendJson(api("/notebooks"), "POST", { name: "  Diário  " });

      expect(response.status).toBe(201);
      const notebook = (await response.json()) as NotebookBody;
      expect(notebook).toEqual({
        id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        ),
        name: "Diário",
        created_at: expect.any(String),
        updated_at: notebook.created_at,
      });
      expect(response.headers.get("location")).toBe(`/notebooks/${notebook.id}`);
      expect(await (await request(api(`/notebooks/${notebook.id}`))).json()).toEqual(notebook);
    });
  });

  test.each([
    ["a missing name", {}],
    ["a blank name", { name: " \u0085 " }],
    ["a name over 20 characters", { name: "a".repeat(21) }],
  ])("rejects %s", async (_, body) => {
    await withServer(async (api) => {
      const response = await sendJson(api("/notebooks"), "POST", body);

      expect(response.status).toBe(400);
      expect(await errorPointers(response)).toEqual(["#/name"]);
    });
  });

  test("returns 409 when an active notebook already has the name, ignoring case", async () => {
    await withServer(async (api) => {
      await sendJson(api("/notebooks"), "POST", { name: "Plantas" });

      const response = await sendJson(api("/notebooks"), "POST", { name: "PLANTAS" });

      expect(response.status).toBe(409);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(await response.json()).toMatchObject({
        detail: "A notebook named PLANTAS already exists.",
      });
    });
  });

  test("reuses the name of an archived notebook", async () => {
    await withServer(async (api) => {
      const first = (await (
        await sendJson(api("/notebooks"), "POST", { name: "Plantas" })
      ).json()) as NotebookBody;
      await request(api(`/notebooks/${first.id}`), { method: "DELETE" });

      const response = await sendJson(api("/notebooks"), "POST", { name: "Plantas" });

      expect(response.status).toBe(201);
    });
  });
});

describe("GET /notebooks", () => {
  test("lists the active notebooks in creation order", async () => {
    await withServer(async (api, client) => {
      await client`
        INSERT INTO notebooks (id, name, created_at, deleted_at) VALUES
          ('00000000-0000-4000-8000-000000000001', 'Plantas', '2026-01-02T10:00:00Z', NULL),
          ('00000000-0000-4000-8000-000000000002', 'Diário', '2026-01-01T10:00:00Z', NULL),
          ('00000000-0000-4000-8000-000000000003', 'Velho', '2026-01-03T10:00:00Z', now())
      `;

      const response = await request(api("/notebooks"));

      expect(response.status).toBe(200);
      expect(((await response.json()) as NotebookBody[]).map((notebook) => notebook.name)).toEqual([
        "Diário",
        "Plantas",
      ]);
    });
  });
});

describe("GET /notebooks/:id", () => {
  test("returns 404 when the notebook does not exist or was archived", async () => {
    await withServer(async (api, client) => {
      const archived = "00000000-0000-4000-8000-000000000002";
      await client`INSERT INTO notebooks (id, name, deleted_at) VALUES (${archived}, 'Velho', now())`;

      for (const missing of [id, archived]) {
        const response = await request(api(`/notebooks/${missing}`));
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({
          detail: `Notebook ${missing} does not exist.`,
        });
      }
    });
  });

  test("returns 400 when the ID is not a UUID", async () => {
    await withServer(async (api) => {
      const response = await request(api("/notebooks/abc"));

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ detail: "Notebook ID must be a UUID." });
    });
  });
});

describe("PUT /notebooks/:id", () => {
  test("creates the notebook under the client ID and returns its location", async () => {
    await withServer(async (api) => {
      const response = await sendJson(api(`/notebooks/${id}`), "PUT", { name: "Faculdade" });

      expect(response.status).toBe(201);
      expect(response.headers.get("location")).toBe(`/notebooks/${id}`);
      expect(await response.json()).toMatchObject({ id, name: "Faculdade" });
    });
  });

  test("renames an existing notebook, keeping created_at", async () => {
    await withServer(async (api, client) => {
      await client`
        INSERT INTO notebooks (id, name, created_at, updated_at)
        VALUES (${id}, 'Faculdade', '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z')
      `;

      const response = await sendJson(api(`/notebooks/${id}`), "PUT", { name: "Mestrado" });

      expect(response.status).toBe(200);
      const notebook = (await response.json()) as NotebookBody;
      expect(notebook).toMatchObject({
        id,
        name: "Mestrado",
        created_at: "2026-01-01T10:00:00.000Z",
      });
      expect(notebook.updated_at).not.toBe("2026-01-01T10:00:00.000Z");
    });
  });

  test("returns 409 when the ID belongs to an archived notebook", async () => {
    await withServer(async (api, client) => {
      await client`INSERT INTO notebooks (id, name, deleted_at) VALUES (${id}, 'Velho', now())`;

      const response = await sendJson(api(`/notebooks/${id}`), "PUT", { name: "Novo" });

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ detail: `Notebook ${id} was archived.` });
    });
  });

  test("returns 409 when another active notebook has the name", async () => {
    await withServer(async (api) => {
      await sendJson(api("/notebooks"), "POST", { name: "Diário" });

      const response = await sendJson(api(`/notebooks/${id}`), "PUT", { name: "diário" });

      expect(response.status).toBe(409);
    });
  });
});

describe("PATCH /notebooks/:id", () => {
  test("renames the notebook", async () => {
    await withServer(async (api, client) => {
      await client`INSERT INTO notebooks (id, name) VALUES (${id}, 'Faculdade')`;

      const response = await sendJson(api(`/notebooks/${id}`), "PATCH", { name: "Estudos" });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id, name: "Estudos" });
    });
  });

  test("returns 409 when another active notebook has the name", async () => {
    await withServer(async (api, client) => {
      await client`INSERT INTO notebooks (id, name) VALUES (${id}, 'Faculdade')`;
      await sendJson(api("/notebooks"), "POST", { name: "Diário" });

      const response = await sendJson(api(`/notebooks/${id}`), "PATCH", { name: "DIÁRIO" });

      expect(response.status).toBe(409);
    });
  });

  test("returns 404 when the notebook was archived", async () => {
    await withServer(async (api, client) => {
      await client`INSERT INTO notebooks (id, name, deleted_at) VALUES (${id}, 'Velho', now())`;

      const response = await sendJson(api(`/notebooks/${id}`), "PATCH", { name: "Novo" });

      expect(response.status).toBe(404);
    });
  });
});

describe("DELETE /notebooks/:id", () => {
  test("archives a notebook that still has notes, keeping the notes reachable by ID", async () => {
    await withServer(async (api) => {
      const notebook = (await (
        await sendJson(api("/notebooks"), "POST", { name: "Diário" })
      ).json()) as NotebookBody;
      const note = (await (
        await sendJson(api("/notes"), "POST", {
          notebook_id: notebook.id,
          content: "Ok",
          date: "2025",
        })
      ).json()) as { id: string };

      const response = await request(api(`/notebooks/${notebook.id}`), { method: "DELETE" });

      expect(response.status).toBe(204);
      expect((await request(api(`/notebooks/${notebook.id}`))).status).toBe(404);
      expect(await (await request(api("/notebooks"))).json()).toEqual([]);
      expect((await request(api(`/notes?notebook=${notebook.id}`))).status).toBe(404);
      expect((await request(api(`/notes/${note.id}`))).status).toBe(200);
      expect((await request(api(`/notebooks/${notebook.id}`), { method: "DELETE" })).status).toBe(
        404,
      );
    });
  });
});
