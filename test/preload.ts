import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { runMigrations } from "../src/db/migrate";
import { TEST_PASSWORD } from "./password";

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
