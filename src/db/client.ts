import { drizzle } from "drizzle-orm/bun-sql/postgres";
import { databaseUrl } from "../config";

export function connectDatabase() {
  return drizzle(databaseUrl());
}
