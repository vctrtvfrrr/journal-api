import type { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { masterPasswordHash } from "../src/config";
import { connectDatabase } from "../src/db/client";
import { CONTRACT_VERSION } from "../src/http/contract-version";
import { serve } from "../src/server";
import { TEST_PASSWORD } from "./password";

export type Api = (path: string) => URL;

export const contractVersion = { "contract-version": CONTRACT_VERSION };

let token: string | undefined;

export function request(url: URL, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("contract-version", CONTRACT_VERSION);
  if (token) headers.set("authorization", `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}

export function sendJson(url: URL, method: string, body: unknown) {
  return request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function login(api: Api, name = "Test device") {
  const response = await fetch(api("/devices"), {
    method: "POST",
    headers: { "content-type": "application/json", ...contractVersion },
    body: JSON.stringify({ password: TEST_PASSWORD, name }),
  });
  return (await response.json()) as { id: string; token: string };
}

export async function withServer(run: (api: Api, client: SQL) => Promise<void>) {
  await using pool = connectDatabase().$client;
  using client = await pool.reserve();

  await client`BEGIN`;
  try {
    using server = serve(drizzle({ client }), {
      passwordHash: masterPasswordHash(),
      hostname: "127.0.0.1",
      port: 0,
    });
    const api: Api = (path) => new URL(path, server.url);
    token = (await login(api)).token;
    await run(api, client);
  } finally {
    token = undefined;
    await client`ROLLBACK`;
  }
}

export async function errorPointers(response: Response) {
  const problem = (await response.json()) as { errors: { pointer: string }[] };
  return problem.errors.map((error) => error.pointer);
}
