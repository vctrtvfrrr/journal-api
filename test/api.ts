import type { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { masterPasswordHash } from "../src/config";
import { connectDatabase } from "../src/db/client";
import { CONTRACT_VERSION } from "../src/http/contract-version";
import { serve } from "../src/server";
import { type ContractClient, contractClient } from "./contract";
import { TEST_PASSWORD } from "./password";

export interface TestServer {
  api: ContractClient;
  clientFor: (token?: string) => ContractClient;
  cookieClientFor: (token: string, fetchMetadata?: Record<string, string>) => ContractClient;
  login: (name?: string) => Promise<{ id: string; token: string }>;
  loginWithCookie: (name?: string) => Promise<{ id: string; token: string }>;
  url: (path: string) => URL;
  sql: SQL;
}

export const contractVersion = { "contract-version": CONTRACT_VERSION };

export const TRUSTED_ORIGIN = "https://app.journal.test";
export const SAME_ORIGIN: Record<string, string> = { "sec-fetch-site": "same-origin" };

const TOKEN_COOKIE = /^__Host-journal_token=([^;]+);/;

export function cookieHeader(token: string) {
  return { cookie: `__Host-journal_token=${token}` };
}

export function cookieToken(response: Response) {
  return TOKEN_COOKIE.exec(response.headers.get("set-cookie") ?? "")?.[1];
}

export async function withServer(run: (server: TestServer) => Promise<void>) {
  await using pool = connectDatabase().$client;
  using sql = await pool.reserve();

  await sql`BEGIN`;
  try {
    using server = serve(drizzle({ client: sql }), {
      passwordHash: masterPasswordHash(),
      trustedOrigins: [TRUSTED_ORIGIN],
      hostname: "127.0.0.1",
      port: 0,
    });
    const baseUrl = server.url.href.replace(/\/$/, "");
    const clientFor = (token?: string) =>
      contractClient(baseUrl, token ? { authorization: `Bearer ${token}` } : {});
    const cookieClientFor = (token: string, fetchMetadata = SAME_ORIGIN) =>
      contractClient(baseUrl, { ...cookieHeader(token), ...fetchMetadata });

    async function login(name = "Test device") {
      const { data } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name },
      });
      if (!data || !("token" in data)) throw new Error("The login did not return a token.");
      return data;
    }

    async function loginWithCookie(name = "Browser") {
      const { data, response } = await clientFor().POST("/devices", {
        body: { password: TEST_PASSWORD, name, token_delivery: "cookie" },
        headers: SAME_ORIGIN,
      });
      return { id: data!.id, token: cookieToken(response)! };
    }

    const { token } = await login();
    await run({
      api: clientFor(token),
      clientFor,
      cookieClientFor,
      login,
      loginWithCookie,
      url: (path) => new URL(path, server.url),
      sql,
    });
  } finally {
    await sql`ROLLBACK`;
  }
}

export function errorPointers(problem: unknown) {
  return (problem as { errors: { pointer: string }[] }).errors.map((error) => error.pointer);
}
