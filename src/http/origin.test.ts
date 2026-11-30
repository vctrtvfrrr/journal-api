import { describe, expect, test } from "bun:test";
import {
  contractVersion,
  cookieHeader,
  SAME_ORIGIN,
  TRUSTED_ORIGIN,
  withServer,
} from "../../test/api";
import { expectContractResponse, implementedOperations } from "../../test/contract";

const UNTRUSTED_REQUESTS: [string, Record<string, string>][] = [
  ["without Sec-Fetch-Site", {}],
  ["cross-site", { "sec-fetch-site": "cross-site" }],
  [
    "same-site from an untrusted origin",
    { "sec-fetch-site": "same-site", origin: "https://evil.journal.test" },
  ],
  ["same-site without an Origin", { "sec-fetch-site": "same-site" }],
];

const DATA_CHANGING_OPERATIONS = implementedOperations()
  .filter(({ method, operation }) => method !== "get" && operation.security?.length !== 0)
  .map(({ method, path }) => [method.toUpperCase(), path]);

function concrete(path: string) {
  return path.replaceAll(/\{[^}]+\}/g, crypto.randomUUID());
}

describe("origin of cookie requests", () => {
  test.each(DATA_CHANGING_OPERATIONS)(
    "%s %s returns 403 to untrusted origins",
    async (method, path) => {
      await withServer(async ({ loginWithCookie, url }) => {
        const { token } = await loginWithCookie();

        for (const [, fetchMetadata] of UNTRUSTED_REQUESTS) {
          const response = await fetch(url(concrete(path)), {
            method,
            headers: {
              ...contractVersion,
              ...cookieHeader(token),
              ...fetchMetadata,
            },
          });

          await expectContractResponse(method, path, response.clone());
          expect(response.status).toBe(403);
          expect(response.headers.get("content-type")).toBe("application/problem+json");
        }
      });
    },
  );

  test.each([
    ["same-origin", SAME_ORIGIN],
    ["same-site from a trusted origin", { "sec-fetch-site": "same-site", origin: TRUSTED_ORIGIN }],
  ])("accepts a change from %s", async (_, fetchMetadata) => {
    await withServer(async ({ cookieClientFor, loginWithCookie }) => {
      const { token } = await loginWithCookie();

      const { response } = await cookieClientFor(token, fetchMetadata).POST("/tasks", {
        body: { title: "Water the plants" },
      });

      expect(response.status).toBe(201);
    });
  });

  test("does not check reads", async () => {
    await withServer(async ({ cookieClientFor, loginWithCookie }) => {
      const { token } = await loginWithCookie();

      const { response } = await cookieClientFor(token, { "sec-fetch-site": "cross-site" }).GET(
        "/tasks",
      );

      expect(response.status).toBe(200);
    });
  });

  test("does not check requests with a Bearer token, which ignore the cookie", async () => {
    await withServer(async ({ clientFor, login, loginWithCookie }) => {
      const bearer = await login("Phone");
      const cookie = await loginWithCookie();

      const { response } = await clientFor(bearer.token).POST("/tasks", {
        body: { title: "Water the plants" },
        headers: { ...cookieHeader(cookie.token), "sec-fetch-site": "cross-site" },
      });

      expect(response.status).toBe(201);
    });
  });

  test("authenticates by an Authorization header even when it is invalid and the cookie is valid", async () => {
    await withServer(async ({ clientFor, loginWithCookie }) => {
      const cookie = await loginWithCookie();

      const { response } = await clientFor("jrnl_unknown").GET("/tasks", {
        headers: { ...cookieHeader(cookie.token), ...SAME_ORIGIN },
      });

      expect(response.status).toBe(401);
    });
  });
});

describe("check order for cookie requests", () => {
  const crossSite = (token: string) => ({
    ...cookieHeader(token),
    "sec-fetch-site": "cross-site",
  });

  test("checks the contract version before the origin", async () => {
    await withServer(async ({ loginWithCookie, url }) => {
      const { token } = await loginWithCookie();

      const response = await fetch(url("/tasks"), { method: "POST", headers: crossSite(token) });
      await expectContractResponse("POST", "/tasks", response.clone());

      expect(response.status).toBe(400);
    });
  });

  test("checks the token before the origin", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), {
        method: "POST",
        headers: { ...contractVersion, ...crossSite("jrnl_unknown") },
      });
      await expectContractResponse("POST", "/tasks", response.clone());

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(
        'Bearer realm="journal", error="invalid_token"',
      );
    });
  });

  test.each([
    ["an unknown path (404)", "/missing", "POST"],
    ["an unsupported method (405)", "/tasks", "PUT"],
    ["a body that is not JSON (415)", "/tasks", "POST"],
  ])("checks the origin before %s", async (_, path, method) => {
    await withServer(async ({ loginWithCookie, url }) => {
      const { token } = await loginWithCookie();

      const response = await fetch(url(path), {
        method,
        headers: { ...contractVersion, ...crossSite(token), "content-type": "text/plain" },
        body: "title",
      });

      expect(response.status).toBe(403);
    });
  });
});
