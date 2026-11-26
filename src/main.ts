import { masterPasswordHash, trustedOrigins } from "./config";
import { connectDatabase } from "./db/client";
import { runMigrations } from "./db/migrate";
import { serve } from "./server";

const passwordHash = masterPasswordHash();
const origins = trustedOrigins();
const db = connectDatabase();
await runMigrations(db);
serve(db, { passwordHash, trustedOrigins: origins });
