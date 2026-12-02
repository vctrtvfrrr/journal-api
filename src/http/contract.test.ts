import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { describe, expect, spyOn, test } from "bun:test";
import { contractVersion, withServer } from "../../test/api";
import { expectContractResponse, operations } from "../../test/contract";
import { systemClock } from "../lib/clock";
import { callbackRoutes } from "../modules/agenda/callback.routes";
import { agendaDependencies } from "../modules/agenda/agenda";
import { healthRoutes } from "../modules/health/health.routes";
import { appRoutes } from "../server";
import { originPolicy } from "./origin";

const UNSUPPORTED = "tag:journal,2026:contract-version-unsupported";

function concrete(path: string) {
  return path.replaceAll(/\{([^}]+)\}/g, (_, parameter) =>
    parameter === "date" || parameter === "starts_on" ? "2026-11-30" : Bun.randomUUIDv7(),
  );
}

describe("contract", () => {
  const agenda = operations().filter(({ operation }) => operation.tags?.includes("Agenda"));

  test.each(
    agenda
      .filter(
        ({ operation }) => !operation["x-contract-version-exempt"] && "500" in operation.responses,
      )
      .map(({ method, path }) => [method.toUpperCase(), path]),
  )("%s %s redacts unexpected database errors", async (method, path) => {
    await withServer(async ({ url, login, sql }) => {
      const { token } = await login();
      await sql`ALTER TABLE devices RENAME TO unavailable_devices`;
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const response = await fetch(url(concrete(path)), {
          method,
          headers: { ...contractVersion, authorization: `Bearer ${token}` },
        });
        await expectContractResponse(method, path, response.clone());
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ detail: "An unexpected error occurred." });
        expect(logged.mock.calls).toEqual([["Error", 500]]);
      } finally {
        logged.mockRestore();
      }
    });
  });

  test("serves the contract routes for implemented operations", () => {
    const db = {} as BunSQLDatabase;
    const routes = {
      ...healthRoutes(db),
      ...callbackRoutes(db, agendaDependencies(db, systemClock)),
      ...appRoutes(db, "", originPolicy([])),
    };
    const served = Object.entries(routes).flatMap(([path, handlers]) =>
      Object.keys(handlers).map((method) => `${method} ${path.replaceAll(/:([^/]+)/g, "{$1}")}`),
    );
    const declared = operations().map(({ method, path }) => `${method.toUpperCase()} ${path}`);

    expect(served.toSorted()).toEqual(declared.toSorted());
  });

  test.each(
    operations()
      .filter(({ operation }) => !operation["x-contract-version-exempt"])
      .map(({ method, path }) => [method.toUpperCase(), path]),
  )("%s %s rejects a request without Contract-Version", async (method, path) => {
    await withServer(async ({ url }) => {
      const response = await fetch(url(concrete(path)), { method });

      await expectContractResponse(method, path, response.clone());
      expect(response.status).toBe(400);
      expect(((await response.json()) as { type: string }).type).toBe(UNSUPPORTED);
    });
  });

  test.each(
    operations()
      .filter(({ operation }) => operation.security?.length !== 0)
      .map(({ method, path }) => [method.toUpperCase(), path]),
  )("%s %s rejects a request without a token", async (method, path) => {
    await withServer(async ({ url }) => {
      const response = await fetch(url(concrete(path)), { method, headers: contractVersion });

      await expectContractResponse(method, path, response.clone());
      expect(response.status).toBe(401);
    });
  });

  test.each(
    operations()
      .filter(({ operation }) => operation.requestBody)
      .map(({ method, path }) => [method.toUpperCase(), path]),
  )("%s %s rejects a body that is not JSON", async (method, path) => {
    await withServer(async ({ url, login }) => {
      const { token } = await login("Phone");
      const response = await fetch(url(concrete(path)), {
        method,
        headers: {
          ...contractVersion,
          authorization: `Bearer ${token}`,
          "content-type": "text/plain",
        },
        body: "title",
      });

      await expectContractResponse(method, path, response.clone());
      expect(response.status).toBe(415);
    });
  });
});
