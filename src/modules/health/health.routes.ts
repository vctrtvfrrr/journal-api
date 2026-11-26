import { sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { withContractVersion } from "../../http/contract-version";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";

export function healthRoutes(db: BunSQLDatabase) {
  return {
    "/health": {
      GET: async () => {
        try {
          await db.execute(sql`SELECT 1`);
        } catch (error) {
          console.error(error);
          return withContractVersion(problem(503, "The database is unavailable."));
        }
        return withContractVersion(json<Schema<"Health">>({ status: "ok" }));
      },
    },
  };
}
