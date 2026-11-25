import { describe, expect, test } from "bun:test";
import { contractVersion, withServer } from "../../test/api";
import { expectContractResponse } from "../../test/contract";
import { CONTRACT_VERSION, isSupported, minimumVersion } from "./contract-version";

const UNSUPPORTED = "tag:journal,2026:contract-version-unsupported";

describe("minimum contract version", () => {
  test.each([
    ["0.2.1", "0.0.0"],
    ["1.0.0", "1.0.0"],
    ["2.7.3", "2.0.0"],
  ])("is the first version of the major of %s", (apiVersion, minimum) => {
    expect(minimumVersion(apiVersion)).toBe(minimum);
  });

  test.each([
    ["0.0.0", "0.2.1", true],
    ["0.9.0", "0.2.1", true],
    ["1.0.0", "1.4.2", true],
    ["0.9.9", "1.4.2", false],
    ["1.9.9", "2.0.0", false],
    ["3.0.0", "2.0.0", true],
    ["1.10.0", "1.9.0", true],
  ])("accepts Client %s against API %s: %p", (clientVersion, apiVersion, supported) => {
    expect(isSupported(clientVersion, apiVersion)).toBe(supported);
  });
});

describe("Contract-Version request header", () => {
  test("is checked on login too", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/devices"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "anything", name: "Phone" }),
      });

      await expectContractResponse("POST", "/devices", response.clone());
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(response.headers.get("contract-version")).toBe(CONTRACT_VERSION);
      expect(await response.json()).toEqual({
        type: UNSUPPORTED,
        title: "Bad Request",
        status: 400,
        detail: "The request requires the Contract-Version header.",
        minimum_version: "0.0.0",
      });
    });
  });

  test.each(["", "1", "1.2", "01.2.3", "1.2.3-beta", "v1.2.3"])(
    "rejects the malformed value %p",
    async (version) => {
      await withServer(async ({ url }) => {
        const response = await fetch(url("/tasks"), { headers: { "contract-version": version } });

        await expectContractResponse("GET", "/tasks", response.clone());
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          type: UNSUPPORTED,
          detail: "Contract-Version must be a MAJOR.MINOR.PATCH version.",
          minimum_version: "0.0.0",
        });
      });
    },
  );

  test("accepts a Client newer than the API", async () => {
    await withServer(async ({ url, login }) => {
      const { token } = await login("Phone");
      const response = await fetch(url("/tasks"), {
        headers: { "contract-version": "99.0.0", authorization: `Bearer ${token}` },
      });

      expect(response.status).toBe(200);
    });
  });

  test.each([
    ["authentication", "GET", "/tasks", {}],
    ["unknown paths", "GET", "/missing", {}],
    ["unsupported methods", "PATCH", "/devices", {}],
    ["the request content type", "POST", "/devices", { "content-type": "text/plain" }],
  ])("is checked before %s", async (_, method, path, headers) => {
    await withServer(async ({ url }) => {
      const response = await fetch(url(path), {
        method,
        headers,
        body: method === "GET" ? null : "x",
      });

      expect(response.status).toBe(400);
      expect(((await response.json()) as { type: string }).type).toBe(UNSUPPORTED);
    });
  });

  test("is not checked on a CORS preflight", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/tasks"), {
        method: "OPTIONS",
        headers: { origin: "https://journal.example", "access-control-request-method": "GET" },
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("contract-version")).toBe(CONTRACT_VERSION);
    });
  });
});

describe("Contract-Version response header", () => {
  test.each([
    ["200", "GET", "/tasks", true],
    ["401", "GET", "/tasks", false],
    ["404", "GET", "/missing", true],
    ["405", "PATCH", "/tasks", true],
  ])("is sent on a %s", async (status, method, path, authenticated) => {
    await withServer(async ({ url, login }) => {
      const { token } = await login("Phone");
      const authorization: Record<string, string> = authenticated
        ? { authorization: `Bearer ${token}` }
        : {};
      const response = await fetch(url(path), {
        method,
        headers: { ...contractVersion, ...authorization },
      });

      expect(String(response.status)).toBe(status);
      expect(response.headers.get("contract-version")).toBe(CONTRACT_VERSION);
    });
  });
});
