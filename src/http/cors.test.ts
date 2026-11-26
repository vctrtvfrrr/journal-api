import { describe, expect, test } from "bun:test";
import { contractVersion, TRUSTED_ORIGIN, withServer } from "../../test/api";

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

describe("CORS on responses", () => {
  test.each([
    ["a success", "/tasks", true],
    ["a 401", "/tasks", false],
    ["a 404", "/missing", true],
  ])("lets a trusted origin read %s", async (_, path, authenticated) => {
    await withServer(async ({ login, url }) => {
      const { token } = await login();

      const response = await fetch(url(path), {
        headers: {
          ...contractVersion,
          origin: TRUSTED_ORIGIN,
          ...(authenticated && { authorization: `Bearer ${token}` }),
        },
      });

      expect(Object.fromEntries(response.headers)).toMatchObject({
        "access-control-allow-origin": TRUSTED_ORIGIN,
        "access-control-allow-credentials": "true",
        "access-control-expose-headers":
          "Contract-Version, Location, Retry-After, WWW-Authenticate",
        vary: "Origin",
      });
    });
  });

  test("lets a trusted origin read a contract version problem", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), { headers: { origin: TRUSTED_ORIGIN } });

      expect(response.status).toBe(400);
      expect(response.headers.get("access-control-allow-origin")).toBe(TRUSTED_ORIGIN);
    });
  });

  test("gives an untrusted origin no CORS headers", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), {
        headers: { ...contractVersion, origin: UNTRUSTED_ORIGIN },
      });

      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      expect(response.headers.get("vary")).toBe("Origin");
    });
  });
});
