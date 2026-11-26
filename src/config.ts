export function databaseUrl() {
  const url = Bun.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to the PostgreSQL connection URL.");
  return url;
}

export function masterPasswordHash() {
  const hash = Bun.env.MASTER_PASSWORD_HASH;
  if (!hash?.startsWith("$argon2id$")) {
    throw new Error("Set MASTER_PASSWORD_HASH to the argon2id hash of the master password.");
  }
  return hash;
}

export function trustedOrigins() {
  const entries = (Bun.env.TRUSTED_ORIGINS ?? "").split(",").map((entry) => entry.trim());
  return entries.filter(Boolean).map((entry) => {
    if (!URL.canParse(entry) || new URL(entry).origin !== entry) {
      throw new Error(
        `TRUSTED_ORIGINS has "${entry}", which is not an origin such as https://journal.example.com.`,
      );
    }
    return entry;
  });
}
