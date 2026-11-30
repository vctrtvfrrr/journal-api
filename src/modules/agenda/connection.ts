import { and, eq, exists, isNotNull, notExists, or, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { hashToken } from "../../http/auth";
import type { Schema } from "../../http/json";
import { devices } from "../devices/devices.table";
import type { AgendaDependencies } from "./agenda";
import {
  type GoogleConnectionRow,
  calendars,
  googleConnections,
  googleOAuthRequests,
} from "./agenda.table";
import { GOOGLE_SCOPES, GoogleUnavailable, logAgendaError } from "./google-calendar";
import { publishedCalendars, visibleCalendars } from "./google-event";
import { withKeyedLock } from "./keyed-lock";
import { openSecret, sealSecret } from "./token-cipher";

export const OAUTH_COOKIE_NAME = "__Host-journal_google_oauth";
export const OAUTH_MAX_AGE_SECONDS = 600;
const REVOCATION_TIMEOUT_MS = 5_000;
const CONNECTION_LOCK = "connection";

type Callback = { code?: string; state?: string; error?: string; browserBinding?: string };
type Outcome = "connected" | "denied" | "failed" | "account_mismatch";

function randomSecret() {
  return crypto.getRandomValues(new Uint8Array(32)).toBase64({
    alphabet: "base64url",
    omitPadding: true,
  });
}

function pkceChallenge(verifier: string) {
  return Buffer.from(new Bun.CryptoHasher("sha256").update(verifier).digest()).toString(
    "base64url",
  );
}

function hasRequiredScopes(scopes: string[]) {
  return GOOGLE_SCOPES.every((scope) => scopes.includes(scope));
}

function matchesConnection(
  request: typeof googleOAuthRequests.$inferSelect,
  connection: { id: string; generation: number } | undefined,
) {
  return (
    request.connection_id === (connection?.id ?? null) &&
    request.connection_generation === (connection?.generation ?? null)
  );
}

export async function startAuthorization(
  db: BunSQLDatabase,
  { clock, config, google }: AgendaDependencies,
  deviceId: string,
): Promise<{ authorizationUrl: string; browserBinding: string } | "not_configured"> {
  if (!config || !google) return "not_configured";

  return withKeyedLock(CONNECTION_LOCK, async () => {
    const state = randomSecret();
    const codeVerifier = randomSecret();
    const browserBinding = randomSecret();
    const authorizationUrl = google.authorizationUrl({
      state,
      codeChallenge: pkceChallenge(codeVerifier),
    });
    const sealedVerifier = await sealSecret(config.tokenKey, codeVerifier);

    await db.transaction(async (tx) => {
      const [connection] = await tx
        .select({
          id: googleConnections.id,
          generation: googleConnections.generation,
        })
        .from(googleConnections);
      await tx.delete(googleOAuthRequests);
      await tx.insert(googleOAuthRequests).values({
        state_hash: hashToken(state),
        browser_binding_hash: hashToken(browserBinding),
        device_id: deviceId,
        code_verifier: sealedVerifier,
        connection_id: connection?.id,
        connection_generation: connection?.generation,
        expires_at: new Date(clock.now().getTime() + OAUTH_MAX_AGE_SECONDS * 1_000),
      });
    });
    return { authorizationUrl, browserBinding };
  });
}

export async function completeAuthorization(
  db: BunSQLDatabase,
  { clock, config, google, accessTokens, sync }: AgendaDependencies,
  { code, state, error, browserBinding }: Callback,
): Promise<Outcome> {
  if (!config || !google || !state) return "failed";

  return withKeyedLock(CONNECTION_LOCK, async () => {
    const [request] = await db
      .delete(googleOAuthRequests)
      .where(eq(googleOAuthRequests.state_hash, hashToken(state)))
      .returning();
    if (
      !request ||
      !browserBinding ||
      request.browser_binding_hash !== hashToken(browserBinding) ||
      request.expires_at <= clock.now()
    )
      return "failed";

    const [device] = await db
      .select({ id: devices.id })
      .from(devices)
      .where(eq(devices.id, request.device_id));
    const [connection] = await db.select().from(googleConnections);
    if (!device || !matchesConnection(request, connection)) return "failed";
    if (error === "access_denied") return "denied";
    if (error || !code) return "failed";

    let grant;
    try {
      const verifier = await openSecret(config.tokenKey, request.code_verifier);
      grant = await google.exchangeCode({ code, codeVerifier: verifier });
    } catch (failure) {
      logAgendaError(failure, 303);
      return "failed";
    }
    if (!hasRequiredScopes(grant.scopes)) return "failed";
    const sealedToken =
      grant.refreshToken && (await sealSecret(config.tokenKey, grant.refreshToken));

    const result = await db.transaction(async (tx): Promise<Outcome> => {
      // A Device may be revoked while the Google exchange is in flight.
      const [device] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(eq(devices.id, request.device_id))
        .for("key share");
      const [current] = await tx.select().from(googleConnections).for("update");
      if (!device || !matchesConnection(request, current)) return "failed";
      if (current && current.google_sub !== grant.identity.sub) return "account_mismatch";

      const refreshToken =
        sealedToken ||
        (current && hasRequiredScopes(current.scopes) ? current.refresh_token : null);
      if (!refreshToken) return "failed";

      const values = {
        account_email: grant.identity.email,
        scopes: grant.scopes,
        refresh_token: refreshToken,
        status: "connected" as const,
      };
      if (current) {
        await tx
          .update(googleConnections)
          .set({ ...values, generation: current.generation + 1 })
          .where(eq(googleConnections.id, current.id));
      } else {
        await tx.insert(googleConnections).values({ ...values, google_sub: grant.identity.sub });
      }
      return "connected";
    });

    if (result === "connected") {
      if (connection) accessTokens?.forget(connection.id);
      sync.request({ force: true });
    }
    return result;
  });
}

export async function disconnect(
  db: BunSQLDatabase,
  { accessTokens, config, google }: AgendaDependencies,
): Promise<void> {
  await withKeyedLock(CONNECTION_LOCK, async () => {
    const connection = await db.transaction(async (tx) => {
      await tx.delete(googleOAuthRequests);
      const [connection] = await tx.delete(googleConnections).returning();
      return connection;
    });
    if (!connection) return;
    accessTokens?.forget(connection.id);
    if (!config || !google || !connection.refresh_token) return;
    try {
      const token = await openSecret(config.tokenKey, connection.refresh_token);
      await google.revoke(token, REVOCATION_TIMEOUT_MS);
    } catch (failure) {
      logAgendaError(failure, 204);
    }
  });
}

export async function connectionState(
  db: BunSQLDatabase,
  { config, google, sync }: AgendaDependencies,
): Promise<Schema<"CalendarConnection">> {
  const empty = {
    account_email: null,
    sync_in_progress: false,
    has_local_snapshot: false,
    last_synced_at: null,
    last_sync_error: null,
  };
  if (!config || !google) return { status: "not_configured", ...empty };

  const sameConnection = eq(calendars.connection_id, googleConnections.id);
  const imported = db
    .select({ id: calendars.id })
    .from(calendars)
    .where(and(sameConnection, publishedCalendars()));
  const eligible = db
    .select({ id: calendars.id })
    .from(calendars)
    .where(and(sameConnection, visibleCalendars()));
  const hasLocalSnapshot = or(
    exists(imported),
    and(isNotNull(googleConnections.list_imported_at), notExists(eligible)),
  );
  const [connection] = await db
    .select({
      status: googleConnections.status,
      account_email: googleConnections.account_email,
      last_synced_at: googleConnections.last_synced_at,
      last_sync_error: googleConnections.last_sync_error,
      has_local_snapshot: sql<boolean>`${hasLocalSnapshot}`,
    })
    .from(googleConnections);
  if (!connection) return { status: "not_connected", ...empty };

  return {
    ...connection,
    sync_in_progress: sync.inProgress(),
    last_synced_at: connection.last_synced_at?.toISOString() ?? null,
  };
}

type SyncDependencies = Omit<AgendaDependencies, "sync">;
export type AgendaTransaction = Parameters<Parameters<BunSQLDatabase["transaction"]>[0]>[0];

export function connectionGeneration(connection: GoogleConnectionRow) {
  return and(
    eq(googleConnections.id, connection.id),
    eq(googleConnections.generation, connection.generation),
    eq(googleConnections.status, "connected"),
  );
}

/** Lock the connection row before publishing work from a captured generation. */
export async function lockGoogleConnection(tx: AgendaTransaction, connection: GoogleConnectionRow) {
  const [current] = await tx
    .select({ id: googleConnections.id })
    .from(googleConnections)
    .where(connectionGeneration(connection))
    .for("update");
  return !!current;
}

export async function getGoogleAccess(deps: SyncDependencies, connection: GoogleConnectionRow) {
  const { config, google, accessTokens } = deps;
  if (!config || !google || !accessTokens || !connection.refresh_token) {
    throw new GoogleUnavailable("Google Calendar is unavailable.");
  }

  const refreshToken = await openSecret(config.tokenKey, connection.refresh_token);
  const token = await accessTokens.get({
    id: connection.id,
    generation: connection.generation,
    refreshToken,
  });
  return { google, token };
}

export async function markGoogleGrantRevoked(
  db: BunSQLDatabase,
  deps: SyncDependencies,
  connection: GoogleConnectionRow,
) {
  const [revoked] = await db
    .update(googleConnections)
    .set({
      status: "revoked",
      refresh_token: null,
      last_sync_error: "Google authorization was revoked.",
    })
    .where(connectionGeneration(connection))
    .returning({ id: googleConnections.id });
  if (revoked) deps.accessTokens?.forget(revoked.id);
}
