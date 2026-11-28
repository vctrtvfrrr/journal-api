import { describe, expect, test } from "bun:test";
import { TEST_PASSWORD } from "../../../test/password";
import { masterPasswordHash } from "../../config";
import {
  contractVersion,
  cookieToken,
  errorPointers,
  SAME_ORIGIN,
  TRUSTED_ORIGIN,
  withServer,
} from "../../../test/api";
import { expectContractResponse } from "../../../test/contract";

describe("POST /devices", () => {
  test("logs a device in with the master password and returns its token once", async () => {
    await withServer(async ({ clientFor }) => {
      const { data: device, response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name: "  Notebook  " },
        headers: { "user-agent": "journal-tui/1.0" },
      });

      expect(response.status).toBe(201);
      expect(device).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        name: "Notebook",
        user_agent: "journal-tui/1.0",
        created_at: expect.any(String),
        last_used_at: device!.created_at,
        token: expect.stringMatching(/^jrnl_[A-Za-z0-9_-]{43}$/),
      });
      expect(response.headers.get("location")).toBe(`/devices/${device!.id}`);
    });
  });
});

describe("POST /devices with token_delivery cookie", () => {
  test("delivers the token only in an HttpOnly cookie that authenticates requests", async () => {
    await withServer(async ({ clientFor, cookieClientFor }) => {
      const { data: device, response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name: "Browser", token_delivery: "cookie" },
        headers: SAME_ORIGIN,
      });

      expect(response.status).toBe(201);
      expect(device).not.toHaveProperty("token");
      expect(response.headers.get("location")).toBe(`/devices/${device!.id}`);
      expect(response.headers.get("set-cookie")).toMatch(
        /^__Host-journal_token=jrnl_[A-Za-z0-9_-]{43}; Path=\/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict$/,
      );

      const { response: tasks } = await cookieClientFor(cookieToken(response)!).GET("/tasks");
      expect(tasks.status).toBe(200);
    });
  });

  test("delivers the token in the body by default, without a cookie", async () => {
    await withServer(async ({ clientFor }) => {
      const { data, response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name: "Phone", token_delivery: "body" },
      });

      expect(data).toHaveProperty("token");
      expect(response.headers.get("set-cookie")).toBeNull();
    });
  });

  test.each([
    ["without Sec-Fetch-Site", {}],
    ["cross-site", { "sec-fetch-site": "cross-site" }],
    [
      "same-site from an untrusted origin",
      { "sec-fetch-site": "same-site", origin: "https://evil.journal.test" },
    ],
  ])("returns 403 %s", async (_, fetchMetadata) => {
    await withServer(async ({ clientFor }) => {
      const { response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name: "Browser", token_delivery: "cookie" },
        headers: fetchMetadata,
      });

      expect(response.status).toBe(403);
      expect(response.headers.get("set-cookie")).toBeNull();
    });
  });

  test("accepts a same-site login from a trusted origin", async () => {
    await withServer(async ({ clientFor }) => {
      const { response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name: "Browser", token_delivery: "cookie" },
        headers: { "sec-fetch-site": "same-site", origin: TRUSTED_ORIGIN },
      });

      expect(response.status).toBe(201);
    });
  });

  test("does not count a forbidden login as a failed login", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      for (let attempt = 0; attempt < 5; attempt++) {
        await anonymous.POST("/devices", {
          body: { password: "wrong", name: "x", token_delivery: "cookie" },
          headers: { "sec-fetch-site": "cross-site" },
        });
      }

      const { response } = await anonymous.POST("/devices", {
        body: { password: TEST_PASSWORD, name: "x" },
      });
      expect(response.status).toBe(201);
    });
  });

  test("checks the origin before the attempt limit", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      const blockedIp = { "x-forwarded-for": "198.51.100.7" };
      for (let attempt = 0; attempt < 5; attempt++) {
        await anonymous.POST("/devices", {
          body: { password: "wrong", name: "x" },
          headers: blockedIp,
        });
      }

      const { response } = await anonymous.POST("/devices", {
        body: { password: TEST_PASSWORD, name: "x", token_delivery: "cookie" },
        headers: { ...blockedIp, "sec-fetch-site": "cross-site" },
      });

      expect(response.status).toBe(403);
    });
  });

  test("checks the content type before the origin", async () => {
    await withServer(async ({ url }) => {
      const response = await fetch(url("/devices"), {
        method: "POST",
        headers: {
          ...contractVersion,
          "content-type": "text/plain",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ password: TEST_PASSWORD, name: "x", token_delivery: "cookie" }),
      });
      await expectContractResponse("POST", "/devices", response.clone());

      expect(response.status).toBe(415);
    });
  });

  test("checks the body before the origin", async () => {
    await withServer(async ({ clientFor }) => {
      const { response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, token_delivery: "cookie" } as never,
        headers: { "sec-fetch-site": "cross-site" },
      });

      expect(response.status).toBe(400);
    });
  });
});

describe("POST /devices rejections", () => {
  test("returns 401 for a wrong password", async () => {
    await withServer(async ({ clientFor }) => {
      const { response } = await clientFor().POST("/devices", {
        body: { password: "wrong", name: "Notebook" },
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test.each([
    ["a missing name", { password: TEST_PASSWORD }, ["#/name"]],
    ["a name over 50 characters", { password: TEST_PASSWORD, name: "a".repeat(51) }, ["#/name"]],
    ["a missing password", { name: "Notebook" }, ["#/password"]],
    [
      "a null token delivery",
      { password: TEST_PASSWORD, name: "Notebook", token_delivery: null },
      ["#/token_delivery"],
    ],
  ])("returns 400 for %s", async (_, body, pointers) => {
    await withServer(async ({ clientFor }) => {
      const { error, response } = await clientFor().POST("/devices", { body: body as never });

      expect(response.status).toBe(400);
      expect(errorPointers(error)).toEqual(pointers);
    });
  });
});

describe("authentication", () => {
  test.each([
    ["no token", {}, 'Bearer realm="journal"'],
    [
      "an unknown token",
      { authorization: "Bearer jrnl_unknown" },
      'Bearer realm="journal", error="invalid_token"',
    ],
    ["another scheme", { authorization: "Basic abc" }, 'Bearer realm="journal"'],
  ])("returns 401 with %s", async (_, headers, challenge) => {
    await withServer(async ({ url }) => {
      for (const [path, operation] of [
        ["/tasks", "/tasks"],
        ["/notebooks", "/notebooks"],
        ["/notes/abc", "/notes/{id}"],
        ["/devices", "/devices"],
        ["/missing", undefined],
      ] as const) {
        const response = await fetch(url(path), { headers: { ...contractVersion, ...headers } });
        if (operation) await expectContractResponse("GET", operation, response.clone());

        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe(challenge);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
      }
    });
  });

  test("accepts the token returned by the login", async () => {
    await withServer(async ({ login, url }) => {
      const { token } = await login("Notebook");

      const response = await fetch(url("/tasks"), {
        headers: { ...contractVersion, authorization: `bearer ${token}` },
      });
      await expectContractResponse("GET", "/tasks", response.clone());

      expect(response.status).toBe(200);
    });
  });
});

describe("GET /devices", () => {
  test("lists the devices in login order and marks the calling one", async () => {
    await withServer(async ({ api, login }) => {
      const phone = await login("Phone");

      const { data: list, response } = await api.GET("/devices");

      expect(response.status).toBe(200);
      expect(list).toEqual([
        {
          id: expect.any(String),
          name: "Test device",
          user_agent: expect.any(String),
          created_at: expect.any(String),
          last_used_at: expect.any(String),
          current: true,
        },
        {
          id: phone.id,
          name: "Phone",
          user_agent: expect.any(String),
          created_at: expect.any(String),
          last_used_at: expect.any(String),
          current: false,
        },
      ]);
      expect(JSON.stringify(list)).not.toContain(phone.token);
    });
  });
});

const EXPIRED_COOKIE =
  "__Host-journal_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict";

describe("GET /devices/current", () => {
  test("returns the calling Device and sets the cookie again with a full Max-Age", async () => {
    await withServer(async ({ cookieClientFor, loginWithCookie }) => {
      const browser = await loginWithCookie("Browser");

      const { data: device, response } = await cookieClientFor(browser.token).GET(
        "/devices/current",
      );

      expect(response.status).toBe(200);
      expect(device).toEqual({
        id: browser.id,
        name: "Browser",
        user_agent: expect.any(String),
        created_at: expect.any(String),
        last_used_at: expect.any(String),
      });
      expect(response.headers.get("set-cookie")).toBe(
        `__Host-journal_token=${browser.token}; Path=/; Max-Age=34560000; HttpOnly; Secure; SameSite=Strict`,
      );
    });
  });

  test("does not set the cookie for a Bearer request", async () => {
    await withServer(async ({ api }) => {
      const { data: device, response } = await api.GET("/devices/current");

      expect(device!.name).toBe("Test device");
      expect(response.headers.get("set-cookie")).toBeNull();
    });
  });
});

describe("DELETE /devices/current", () => {
  test("logs the calling Device out and expires the cookie", async () => {
    await withServer(async ({ cookieClientFor, loginWithCookie }) => {
      const browser = cookieClientFor((await loginWithCookie()).token);

      const { response } = await browser.DELETE("/devices/current");

      expect(response.status).toBe(204);
      expect(response.headers.get("set-cookie")).toBe(EXPIRED_COOKIE);
      expect((await browser.GET("/tasks")).response.status).toBe(401);
    });
  });

  test("logs a Bearer Device out", async () => {
    await withServer(async ({ api }) => {
      expect((await api.DELETE("/devices/current")).response.status).toBe(204);
      expect((await api.GET("/tasks")).response.status).toBe(401);
    });
  });
});

describe("DELETE /devices/:id", () => {
  test("revokes another device, whose token stops working at once", async () => {
    await withServer(async ({ api, clientFor, login }) => {
      const phone = await login("Phone");

      const { response } = await api.DELETE("/devices/{id}", {
        params: { path: { id: phone.id } },
      });

      expect(response.status).toBe(204);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect((await clientFor(phone.token).GET("/tasks")).response.status).toBe(401);
      const { data: devices } = await api.GET("/devices");
      expect(devices!.map((device) => device.name)).toEqual(["Test device"]);
    });
  });

  test("logs the calling device out", async () => {
    await withServer(async ({ api }) => {
      const { data: devices } = await api.GET("/devices");
      const [self] = devices!;

      const { response } = await api.DELETE("/devices/{id}", {
        params: { path: { id: self!.id } },
      });

      expect(response.status).toBe(204);
      expect(response.headers.get("set-cookie")).toBe(EXPIRED_COOKIE);
      expect((await api.GET("/tasks")).response.status).toBe(401);
    });
  });

  test("returns 404 for an unknown device", async () => {
    await withServer(async ({ api }) => {
      const { response } = await api.DELETE("/devices/{id}", {
        params: { path: { id: "00000000-0000-7000-8000-000000000001" } },
      });

      expect(response.status).toBe(404);
    });
  });

  test("returns 400 for a malformed ID", async () => {
    await withServer(async ({ api }) => {
      expect(
        (await api.DELETE("/devices/{id}", { params: { path: { id: "abc" } } })).response.status,
      ).toBe(400);
    });
  });

  test("requires a token", async () => {
    await withServer(async ({ clientFor, login }) => {
      const { id } = await login("Phone");

      expect(
        (await clientFor().DELETE("/devices/{id}", { params: { path: { id } } })).response.status,
      ).toBe(401);
    });
  });
});

describe("last_used_at", () => {
  test.each([
    ["refreshes", "2 minutes", true],
    ["keeps", "30 seconds", false],
  ])("%s a timestamp that is %s old on use", async (_, age, refreshed) => {
    await withServer(async ({ api, clientFor, login, sql }) => {
      const phone = await login("Phone");
      const [{ aged }] = await sql`
        UPDATE devices SET last_used_at = now() - ${age}::interval
        WHERE id = ${phone.id} RETURNING last_used_at AS aged`;

      await clientFor(phone.token).GET("/tasks");

      const { data: list } = await api.GET("/devices");
      const lastUsed = new Date(list!.find((device) => device.id === phone.id)!.last_used_at);
      expect(lastUsed > aged).toBe(refreshed);
    });
  });
});

describe("startup", () => {
  test.each([
    ["without MASTER_PASSWORD_HASH", undefined],
    ["with a MASTER_PASSWORD_HASH that is not argon2id", "=19=65536,t=2,p=1/J6i1Thn5hp4do"],
  ])("refuses to start %s", (_, value) => {
    const passwordHash = Bun.env.MASTER_PASSWORD_HASH;
    if (value === undefined) delete Bun.env.MASTER_PASSWORD_HASH;
    else Bun.env.MASTER_PASSWORD_HASH = value;
    try {
      expect(masterPasswordHash).toThrow("Set MASTER_PASSWORD_HASH");
    } finally {
      Bun.env.MASTER_PASSWORD_HASH = passwordHash;
    }
  });
});

describe("login rate limit", () => {
  const from = (ip: string) => ({ "x-forwarded-for": `203.0.113.9, ${ip}` });

  test("blocks an IP after 5 wrong passwords, even with the right one", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      for (let attempt = 0; attempt < 5; attempt++) {
        const { response } = await anonymous.POST("/devices", {
          body: { password: "wrong", name: "x" },
          headers: from("198.51.100.1"),
        });
        expect(response.status).toBe(401);
      }

      const { response: blocked } = await anonymous.POST("/devices", {
        body: { password: TEST_PASSWORD, name: "x" },
        headers: from("198.51.100.1"),
      });

      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("content-type")).toBe("application/problem+json");
      const retryAfter = Number(blocked.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(890);
      expect(retryAfter).toBeLessThanOrEqual(900);
    });
  });

  test("counts failures per client IP, the last X-Forwarded-For entry", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      for (let attempt = 0; attempt < 5; attempt++) {
        await anonymous.POST("/devices", {
          body: { password: "wrong", name: "x" },
          headers: from("198.51.100.1"),
        });
      }

      const { response: other } = await anonymous.POST("/devices", {
        body: { password: TEST_PASSWORD, name: "x" },
        headers: { "x-forwarded-for": "198.51.100.1, 198.51.100.2" },
      });

      expect(other.status).toBe(201);
    });
  });

  test("counts failures per CF-Connecting-IP when Cloudflare sends it", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      const edge = "198.51.100.1";
      for (let attempt = 0; attempt < 5; attempt++) {
        await anonymous.POST("/devices", {
          body: { password: "wrong", name: "x" },
          headers: { ...from(edge), "cf-connecting-ip": "192.0.2.10" },
        });
      }

      const { response: other } = await anonymous.POST("/devices", {
        body: { password: TEST_PASSWORD, name: "x" },
        headers: { ...from(edge), "cf-connecting-ip": "192.0.2.20" },
      });
      const { response: blocked } = await anonymous.POST("/devices", {
        body: { password: TEST_PASSWORD, name: "x" },
        headers: { ...from(edge), "cf-connecting-ip": "192.0.2.10" },
      });

      expect(other.status).toBe(201);
      expect(blocked.status).toBe(429);
    });
  });

  test("counts concurrent wrong passwords before checking them", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      const statuses = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const { response } = await anonymous.POST("/devices", {
            body: { password: "wrong", name: "x" },
            headers: from("198.51.100.1"),
          });
          return response.status;
        }),
      );

      expect(statuses.filter((status) => status === 401)).toHaveLength(5);
      expect(statuses.filter((status) => status === 429)).toHaveLength(5);
    });
  });

  test("does not count successful logins", async () => {
    await withServer(async ({ clientFor }) => {
      const anonymous = clientFor();
      for (let attempt = 0; attempt < 6; attempt++) {
        const { response } = await anonymous.POST("/devices", {
          body: { password: TEST_PASSWORD, name: "x" },
          headers: from("198.51.100.1"),
        });
        expect(response.status).toBe(201);
      }
    });
  });
});
