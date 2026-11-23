import { eq, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { problem } from "./problem";
import { devices } from "./schema";

const LAST_USED_RESOLUTION_MS = 60_000;
const BEARER = /^Bearer +(\S+) *$/i;

type Handler = (
  request: Bun.BunRequest<any>,
  server: Bun.Server<undefined>,
) => Response | Promise<Response>;

type Routes = Record<string, Record<string, Handler>>;

export type Authenticator = ReturnType<typeof authenticator>;

export function masterPasswordHash() {
  const hash = Bun.env.MASTER_PASSWORD_HASH;
  if (!hash?.startsWith("$argon2id$")) {
    throw new Error("Set MASTER_PASSWORD_HASH to the argon2id hash of the master password.");
  }
  return hash;
}

export function generateToken() {
  const secret = crypto.getRandomValues(new Uint8Array(32));
  return `jrnl_${secret.toBase64({ alphabet: "base64url", omitPadding: true })}`;
}

export function hashToken(token: string) {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

export function authenticator(db: BunSQLDatabase) {
  const deviceIds = new WeakMap<Request, string>();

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
      const token = BEARER.exec(request.headers.get("authorization") ?? "")?.[1];
      if (!token) return unauthorized("The request requires a bearer token.");

      const deviceId = await findDevice(token);
      if (!deviceId) {
        return unauthorized("The token is invalid or was revoked.", 'error="invalid_token"');
      }

      deviceIds.set(request, deviceId);
      return handle(request, server);
    }) as H;
  }

  function guardAll<R extends Routes>(routes: R): R {
    return Object.fromEntries(
      Object.entries(routes).map(([path, handlers]) => [
        path,
        Object.fromEntries(
          Object.entries(handlers).map(([method, handle]) => [method, guard(handle)]),
        ),
      ]),
    ) as R;
  }

  return {
    guard,
    guardAll,
    currentDeviceId: (request: Request) => deviceIds.get(request),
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
