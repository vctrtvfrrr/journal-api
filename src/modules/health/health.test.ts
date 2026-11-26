import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { withServer } from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";
import { masterPasswordHash } from "../../config";
import { serve } from "../../server";

describe("GET /health", () => {
  test("answers 200 to a probe without a token or Contract-Version", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/health"));
      await expectContractResponse("GET", "/health", response.clone());

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
    });
  });

  test("answers 503 when the database is unreachable", async () => {
    const client = new SQL(Bun.env.DATABASE_URL!);
    await client.close();
    using server = serve(drizzle({ client }), {
      passwordHash: masterPasswordHash(),
      hostname: "127.0.0.1",
      port: 0,
    });

    const response = await fetch(new URL("/health", server.url));
    await expectContractResponse("GET", "/health", response.clone());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      type: "about:blank",
      title: "Service Unavailable",
      status: 503,
      detail: "The database is unavailable.",
    });
  });
});
