import { eq, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { type OriginPolicy, untrustedOrigin } from "./origin";
import { problem } from "./problem";
import { type Handler, mapHandlers, type Routes } from "./routing";
import { readTokenCookie } from "./token-cookie";
import { devices } from "../modules/devices/devices.table";

const LAST_USED_RESOLUTION_MS = 60_000;
const BEARER = /^Bearer +(\S+) *$/i;
const DATA_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export type Authenticator = ReturnType<typeof authenticator>;

export function generateToken() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return `jrnl_${secret.toBase64({ alphabet: "base64url", omitPadding: true })}`;
}

export function hashToken(token: string) {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

interface Caller {
  deviceId: string;
  cookieToken?: string;
}

export function authenticator(db: BunSQLDatabase, origins: OriginPolicy) {
  const callers = new WeakMap<Request, Caller>();

  async function findDevice(token: string) {
    const [device] = await db
      .select({ id: devices.id, last_used_at: devices.last_used_at })
      .from(devices)
      .where(eq(devices.token_hash, hashToken(token)));
    if (!device) return;

    if (Date.now() - device.last_used_at.getTime() >= LAST_USED_RESOLUTION_MS) {
      await db
        .update(devices)
        .set({ last_used_at: sql`now()` })
        .where(eq(devices.id, device.id));
    }
    return device.id;
  }

  function guard<H extends Handler>(handle: H): H {
    return (async (request, server) => {
      const authorization = request.headers.get("authorization");
      const cookieToken = authorization === null ? readTokenCookie(request) : undefined;
      const token = cookieToken ?? BEARER.exec(authorization ?? "")?.[1];
      if (!token) return unauthorized("The request requires a token.");

      const deviceId = await findDevice(token);
      if (!deviceId) {
        return unauthorized("The token is invalid or was revoked.", 'error="invalid_token"');
      }

      if (
        cookieToken &&
        DATA_CHANGING_METHODS.has(request.method) &&
        !origins.comesFromTrustedOrigin(request)
      ) {
        return untrustedOrigin();
      }

      callers.set(request, { deviceId, cookieToken });
      return handle(request, server);
    }) as H;
  }

  function guardAll<R extends Routes>(routes: R): R {
    return mapHandlers(routes, guard);
  }

  return {
    guard,
    guardAll,
    currentDeviceId: (request: Request) => callers.get(request)?.deviceId,
    cookieToken: (request: Request) => callers.get(request)?.cookieToken,
  };
}

function unauthorized(detail: string, error?: string) {
  const response = problem(401, detail);
  response.headers.set(
    "www-authenticate",
    ['Bearer realm="journal"', error].filter(Boolean).join(", "),
  );
  return response;
}
