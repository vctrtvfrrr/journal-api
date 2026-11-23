import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { migrate } from "drizzle-orm/bun-sql/postgres/migrator";
import { connectDatabase } from "./client";

export async function runMigrations(db: BunSQLDatabase) {
  await migrate(db, { migrationsFolder: `${import.meta.dir}/../../drizzle` });
}

if (import.meta.main) {
  const db = connectDatabase();
  try {
    await runMigrations(db);
  } finally {
    await db.$client.close();
  }
}
