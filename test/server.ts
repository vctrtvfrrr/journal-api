import type { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { connectDatabase } from "../src/db";
import { serve } from "../src/main";

export type Api = (path: string) => URL;

export function sendJson(url: URL, method: string, body: unknown) {
  return fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function withServer(run: (api: Api, client: SQL) => Promise<void>) {
  await using pool = connectDatabase().$client;
  using client = await pool.reserve();

  await client`BEGIN`;
  try {
    using server = serve(drizzle({ client }), { hostname: "127.0.0.1", port: 0 });
    await run((path) => new URL(path, server.url), client);
  } finally {
    await client`ROLLBACK`;
  }
}

export async function errorPointers(response: Response) {
  const problem = (await response.json()) as { errors: { pointer: string }[] };
  return problem.errors.map((error) => error.pointer);
}
