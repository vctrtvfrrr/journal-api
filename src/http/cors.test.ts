import { SQL } from "bun";
import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { contractVersion, TRUSTED_ORIGIN, withServer } from "../../test/api";
import { expectContractResponse } from "../../test/contract";
import { masterPasswordHash } from "../config";
import { serve } from "../server";

const UNTRUSTED_ORIGIN = "https://evil.journal.test";

function preflight(origin: string) {
  return {
    method: "OPTIONS",
    headers: {
      origin,
      "access-control-request-method": "POST",
      "access-control-request-headers": "contract-version, content-type",
    },
  };
}

describe("CORS preflight", () => {
  test("allows a trusted origin to send credentials, before authentication", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), preflight(TRUSTED_ORIGIN));

      expect(response.status).toBe(204);
      expect(Object.fromEntries(response.headers)).toMatchObject({
        "access-control-allow-origin": TRUSTED_ORIGIN,
        "access-control-allow-credentials": "true",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
        "access-control-allow-headers": "Authorization, Content-Type, Contract-Version",
        "access-control-max-age": "7200",
        vary: "Origin",
      });
    });
  });

  test("gives an untrusted origin no CORS headers", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), preflight(UNTRUSTED_ORIGIN));

      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    });
  });
});

function expectCorsFor(origin: string, response: Response) {
  expect(Object.fromEntries(response.headers)).toMatchObject({
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "Contract-Version, Location, Retry-After, WWW-Authenticate",
    vary: "Origin",
  });
}

const fromTrustedOrigin = { headers: { origin: TRUSTED_ORIGIN } };

describe("CORS on responses", () => {
  test("lets a trusted origin read a success", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.GET("/tasks", fromTrustedOrigin);

      expect(response.status).toBe(200);
      expectCorsFor(TRUSTED_ORIGIN, response);
    });
  });

  test("lets a trusted origin read a 401", async () => {
    await withServer(async ({ clientFor }) => {
      const { response } = await clientFor().GET("/tasks", fromTrustedOrigin);

      expect(response.status).toBe(401);
      expectCorsFor(TRUSTED_ORIGIN, response);
    });
  });

  test("lets a trusted origin read a 403", async () => {
    await withServer(async ({ cookieClientFor, loginWithCookie }) => {
      const { token } = await loginWithCookie();
      const crossSite = { "sec-fetch-site": "cross-site", origin: TRUSTED_ORIGIN };

      const { response } = await cookieClientFor(token, crossSite).POST("/tasks", {
        body: { title: "Water the plants" },
      });

      expect(response.status).toBe(403);
      expectCorsFor(TRUSTED_ORIGIN, response);
    });
  });

  test("lets a trusted origin read a 404", async () => {
    await withServer(async ({ login, url }) => {
      const { token } = await login();

      const response = await fetch(url("/missing"), {
        headers: { ...contractVersion, origin: TRUSTED_ORIGIN, authorization: `Bearer ${token}` },
      });

      expect(response.status).toBe(404);
      expectCorsFor(TRUSTED_ORIGIN, response);
    });
  });

  test("lets a trusted origin read a contract version problem", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), { headers: { origin: TRUSTED_ORIGIN } });
      await expectContractResponse("GET", "/tasks", response.clone());

      expect(response.status).toBe(400);
      expectCorsFor(TRUSTED_ORIGIN, response);
    });
  });

  test("lets a trusted origin read a 500", async () => {
    const client = new SQL(Bun.env.DATABASE_URL!);
    await client.close();
    using server = serve(drizzle({ client }), {
      passwordHash: masterPasswordHash(),
      trustedOrigins: [TRUSTED_ORIGIN],
      hostname: "127.0.0.1",
      port: 0,
    });

    const response = await fetch(new URL("/tasks", server.url), {
      headers: { ...contractVersion, origin: TRUSTED_ORIGIN, authorization: "Bearer jrnl_any" },
    });
    await expectContractResponse("GET", "/tasks", response.clone());

    expect(response.status).toBe(500);
    expectCorsFor(TRUSTED_ORIGIN, response);
  });

  test("gives an untrusted origin no CORS headers", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.GET("/tasks", { headers: { origin: UNTRUSTED_ORIGIN } });

      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect(response.headers.get("vary")).toBe("Origin");
    });
  });
});
