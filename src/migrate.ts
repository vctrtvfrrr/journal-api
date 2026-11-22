import { migrate } from "drizzle-orm/bun-sql/postgres/migrator";
import { connectDatabase } from "./db";

const db = connectDatabase();
try {
  await migrate(db, { migrationsFolder: `${import.meta.dir}/../drizzle` });
} finally {
  await db.$client.close();
}
