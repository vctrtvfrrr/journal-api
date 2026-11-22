import { drizzle } from "drizzle-orm/bun-sql/postgres";

export function connectDatabase() {
  const url = Bun.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to the PostgreSQL connection URL.");

  return drizzle(url);
}
