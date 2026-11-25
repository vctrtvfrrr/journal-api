import { describe, expect, test } from "bun:test";
import { TEST_PASSWORD } from "../../../test/password";
import { masterPasswordHash } from "../../config";
import { contractVersion, errorPointers, login, request, withServer } from "../../../test/api";

interface DeviceBody {
  id: string;
  name: string;
  user_agent: string | null;
  created_at: string;
  last_used_at: string;
}

function postDevices(url: URL, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...contractVersion, ...headers },
    body: JSON.stringify(body),
  });
}

describe("POST /devices", () => {
  test("logs a device in with the master password and returns its token once", async () => {
    await withServer(async (api) => {
      const response = await postDevices(
        api("/devices"),
        { password: TEST_PASSWORD, name: "  Notebook  " },
        { "user-agent": "journal-tui/1.0" },
      );

      expect(response.status).toBe(201);
      const device = (await response.json()) as DeviceBody & { token: string };
      expect(device).toEqual({
        id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        name: "Notebook",
        user_agent: "journal-tui/1.0",
        created_at: expect.any(String),
        last_used_at: device.created_at,
        token: expect.stringMatching(/^jrnl_[A-Za-z0-9_-]{43}$/),
      });
      expect(response.headers.get("location")).toBe(`/devices/${device.id}`);
    });
  });
});

describe("POST /devices rejections", () => {
  test("returns 401 for a wrong password", async () => {
    await withServer(async (api) => {
      const response = await postDevices(api("/devices"), { password: "wrong", name: "Notebook" });

      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
    });
  });

  test.each([
    ["a missing name", { password: TEST_PASSWORD }, ["#/name"]],
    ["a name over 50 characters", { password: TEST_PASSWORD, name: "a".repeat(51) }, ["#/name"]],
    ["a missing password", { name: "Notebook" }, ["#/password"]],
  ])("returns 400 for %s", async (_, body, pointers) => {
    await withServer(async (api) => {
      const response = await postDevices(api("/devices"), body);

      expect(response.status).toBe(400);
      expect(await errorPointers(response)).toEqual(pointers);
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
    await withServer(async (api) => {
      for (const path of ["/tasks", "/notebooks", "/notes/abc", "/devices", "/missing"]) {
        const response = await fetch(api(path), { headers: { ...contractVersion, ...headers } });

        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe(challenge);
        expect(response.headers.get("content-type")).toBe("application/problem+json");
      }
    });
  });

  test("accepts the token returned by the login", async () => {
    await withServer(async (api) => {
      const { token } = (await (
        await postDevices(api("/devices"), { password: TEST_PASSWORD, name: "Notebook" })
      ).json()) as { token: string };

      const response = await fetch(api("/tasks"), {
        headers: { ...contractVersion, authorization: `bearer ${token}` },
      });

      expect(response.status).toBe(200);
    });
  });
});

describe("GET /devices", () => {
  test("lists the devices in login order and marks the calling one", async () => {
    await withServer(async (api) => {
      const phone = await login(api, "Phone");

      const response = await request(api("/devices"));

      expect(response.status).toBe(200);
      const list = (await response.json()) as (DeviceBody & { current: boolean })[];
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

describe("DELETE /devices/:id", () => {
  test("revokes another device, whose token stops working at once", async () => {
    await withServer(async (api) => {
      const phone = await login(api, "Phone");
      const asPhone = { headers: { ...contractVersion, authorization: `Bearer ${phone.token}` } };

      const response = await request(api(`/devices/${phone.id}`), {
        method: "DELETE",
        headers: contractVersion,
      });

      expect(response.status).toBe(204);
      expect((await fetch(api("/tasks"), asPhone)).status).toBe(401);
      const names = ((await (await request(api("/devices"))).json()) as DeviceBody[]).map(
        (device) => device.name,
      );
      expect(names).toEqual(["Test device"]);
    });
  });

  test("logs the calling device out", async () => {
    await withServer(async (api) => {
      const [self] = (await (await request(api("/devices"))).json()) as DeviceBody[];

      expect(
        (await request(api(`/devices/${self!.id}`), { method: "DELETE", headers: contractVersion }))
          .status,
      ).toBe(204);
      expect((await request(api("/tasks"))).status).toBe(401);
    });
  });

  test("returns 404 for an unknown device", async () => {
    await withServer(async (api) => {
      const response = await request(api("/devices/00000000-0000-4000-8000-000000000001"), {
        method: "DELETE",
      });

      expect(response.status).toBe(404);
    });
  });

  test("returns 400 for a malformed ID", async () => {
    await withServer(async (api) => {
      expect(
        (await request(api("/devices/abc"), { method: "DELETE", headers: contractVersion })).status,
      ).toBe(400);
    });
  });

  test("requires a token", async () => {
    await withServer(async (api) => {
      const { id } = await login(api, "Phone");

      expect(
        (await fetch(api(`/devices/${id}`), { method: "DELETE", headers: contractVersion })).status,
      ).toBe(401);
    });
  });
});

describe("last_used_at", () => {
  test.each([
    ["refreshes", "2 minutes", true],
    ["keeps", "30 seconds", false],
  ])("%s a timestamp that is %s old on use", async (_, age, refreshed) => {
    await withServer(async (api, client) => {
      const phone = await login(api, "Phone");
      const [{ aged }] = await client`
        UPDATE devices SET last_used_at = now() - ${age}::interval
        WHERE id = ${phone.id} RETURNING last_used_at AS aged`;

      await fetch(api("/tasks"), {
        headers: { ...contractVersion, authorization: `Bearer ${phone.token}` },
      });

      const list = (await (await request(api("/devices"))).json()) as DeviceBody[];
      const lastUsed = new Date(list.find((device) => device.id === phone.id)!.last_used_at);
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
    await withServer(async (api) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const response = await postDevices(
          api("/devices"),
          { password: "wrong", name: "x" },
          from("198.51.100.1"),
        );
        expect(response.status).toBe(401);
      }

      const blocked = await postDevices(
        api("/devices"),
        { password: TEST_PASSWORD, name: "x" },
        from("198.51.100.1"),
      );

      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("content-type")).toBe("application/problem+json");
      const retryAfter = Number(blocked.headers.get("retry-after"));
      expect(retryAfter).toBeGreaterThan(890);
      expect(retryAfter).toBeLessThanOrEqual(900);
    });
  });

  test("counts failures per client IP, the last X-Forwarded-For entry", async () => {
    await withServer(async (api) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await postDevices(api("/devices"), { password: "wrong", name: "x" }, from("198.51.100.1"));
      }

      const other = await postDevices(
        api("/devices"),
        { password: TEST_PASSWORD, name: "x" },
        { "x-forwarded-for": "198.51.100.1, 198.51.100.2" },
      );

      expect(other.status).toBe(201);
    });
  });

  test("counts concurrent wrong passwords before checking them", async () => {
    await withServer(async (api) => {
      const statuses = await Promise.all(
        Array.from({ length: 10 }, async () => {
          const response = await postDevices(
            api("/devices"),
            { password: "wrong", name: "x" },
            from("198.51.100.1"),
          );
          return response.status;
        }),
      );

      expect(statuses.filter((status) => status === 401)).toHaveLength(5);
      expect(statuses.filter((status) => status === 429)).toHaveLength(5);
    });
  });

  test("does not count successful logins", async () => {
    await withServer(async (api) => {
      for (let attempt = 0; attempt < 6; attempt++) {
        const response = await postDevices(
          api("/devices"),
          { password: TEST_PASSWORD, name: "x" },
          from("198.51.100.1"),
        );
        expect(response.status).toBe(201);
      }
    });
  });
});
