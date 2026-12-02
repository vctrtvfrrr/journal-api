import { SQL } from "bun";
import { afterAll } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { runMigrations } from "../src/db/migrate";
import { exercisedResponses, operations, responseKey } from "./contract";
import { TEST_PASSWORD } from "./password";

// Legacy operations share the database failure covered by GET /tasks.
function requiresCoverage(
  { path, operation }: ReturnType<typeof operations>[number],
  status: string,
) {
  return (
    status !== "500" ||
    path.startsWith("/weather/") ||
    operation.tags?.some((tag: string) => tag === "Agenda" || tag === "Rhythms")
  );
}

const TEST_DATABASE = "journal_test";

const mainUrl = Bun.env.DATABASE_URL;
if (!mainUrl) throw new Error("Set DATABASE_URL to the PostgreSQL connection URL.");

const testUrl = new URL(mainUrl);
testUrl.pathname = `/${TEST_DATABASE}`;

await using admin = new SQL(mainUrl);
await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DATABASE} WITH (FORCE)`);
await admin.unsafe(`CREATE DATABASE ${TEST_DATABASE}`);

const db = drizzle(testUrl.href);
try {
  await runMigrations(db);
} finally {
  await db.$client.close();
}

Bun.env.DATABASE_URL = testUrl.href;

Bun.env.MASTER_PASSWORD_HASH = await Bun.password.hash(TEST_PASSWORD, {
  algorithm: "argon2id",
  memoryCost: 1024,
  timeCost: 1,
});

afterAll(() => {
  if (!Bun.env.CONTRACT_COVERAGE) return;

  const missing = operations().flatMap((entry) =>
    Object.keys(entry.operation.responses)
      .filter((status) => requiresCoverage(entry, status))
      .map((status) => responseKey(entry.method, entry.path, status))
      .filter((key) => !exercisedResponses().has(key)),
  );
  if (missing.length > 0) {
    throw new Error(`No test exercises these contract responses:\n${missing.join("\n")}`);
  }
});
