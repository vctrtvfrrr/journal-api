import { asc, eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { z } from "zod";
import { type Authenticator, generateToken, hashToken } from "../../http/auth";
import { readBody } from "../../http/body";
import { clientAddress, loginLimiter } from "./login-limiter";
import { problem } from "../../http/problem";
import { json, type Schema } from "../../http/json";
import { type OriginPolicy, untrustedOrigin } from "../../http/origin";
import { expiredTokenCookie, tokenCookie } from "../../http/token-cookie";
import { devices } from "./devices.table";
import { trimWhitespace } from "../../lib/text";

const deviceFields = {
  id: devices.id,
  name: devices.name,
  user_agent: devices.user_agent,
  created_at: devices.created_at,
  last_used_at: devices.last_used_at,
};

const loginSchema = z
  .object({
    password: z.string().min(1),
    name: z.string().overwrite(trimWhitespace).min(1).max(50),
    token_delivery: z.enum(["body", "cookie"]).default("body"),
  })
  .strict();

export function deviceRoutes(
  db: BunSQLDatabase,
  passwordHash: string,
  auth: Authenticator,
  origins: OriginPolicy,
) {
  const limiter = loginLimiter();

  async function revoke(id: string) {
    const revoked = await db
      .delete(devices)
      .where(eq(devices.id, id))
      .returning({ id: devices.id });
    return revoked.length > 0;
  }

  return {
    "/devices": {
      async POST(request: Request, server: Bun.Server<undefined>) {
        const input = await readBody(request, loginSchema);
        if (input instanceof Response) return input;
        if (input.token_delivery === "cookie" && !origins.comesFromTrustedOrigin(request)) {
          return untrustedOrigin();
        }

        const attempt = limiter.attempt(clientAddress(request, server));
        if ("retryAfterSeconds" in attempt) {
          const response = problem(429, "Too many failed logins. Try again later.");
          response.headers.set("retry-after", String(attempt.retryAfterSeconds));
          return response;
        }

        if (!(await Bun.password.verify(input.password, passwordHash))) {
          return problem(401, "The password is incorrect.");
        }
        attempt.succeeded();

        const token = generateToken();
        const [device] = await db
          .insert(devices)
          .values({
            id: Bun.randomUUIDv7(),
            name: input.name,
            token_hash: hashToken(token),
            user_agent: request.headers.get("user-agent"),
          })
          .returning(deviceFields);

        const location = `/devices/${device!.id}`;
        if (input.token_delivery === "cookie") {
          return json<Schema<"Device">>(device!, {
            status: 201,
            headers: { location, "set-cookie": tokenCookie(token) },
          });
        }
        return json<Schema<"AuthenticatedDevice">>(
          { ...device!, token },
          { status: 201, headers: { location } },
        );
      },
      GET: auth.guard(async (request) => {
        const rows = await db
          .select(deviceFields)
          .from(devices)
          .orderBy(asc(devices.created_at), asc(devices.id));

        const currentId = auth.currentDeviceId(request);
        return json<Schema<"ListedDevice">[]>(
          rows.map((device) => ({ ...device, current: device.id === currentId })),
        );
      }),
    },
    "/devices/current": {
      GET: auth.guard(async (request) => {
        const [device] = await db
          .select(deviceFields)
          .from(devices)
          .where(eq(devices.id, auth.currentDeviceId(request)!));

        const cookieToken = auth.cookieToken(request);
        return json<Schema<"Device">>(device!, {
          headers: cookieToken ? { "set-cookie": tokenCookie(cookieToken) } : {},
        });
      }),
      DELETE: auth.guard(async (request) => {
        await revoke(auth.currentDeviceId(request)!);
        return loggedOut();
      }),
    },
    "/devices/:id": {
      DELETE: auth.guard(async (request: Bun.BunRequest<"/devices/:id">) => {
        const id = z.uuid().safeParse(request.params.id);
        if (!id.success) return problem(400, "Device ID must be a UUID.");

        if (!(await revoke(id.data))) return problem(404, `Device ${id.data} does not exist.`);
        if (id.data === auth.currentDeviceId(request)) return loggedOut();
        return new Response(null, { status: 204 });
      }),
    },
  };
}

function loggedOut() {
  return new Response(null, { status: 204, headers: { "set-cookie": expiredTokenCookie() } });
}
