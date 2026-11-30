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

export type GoogleCalendarConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokenKey: Uint8Array;
};

export function googleCalendarConfig(): GoogleCalendarConfig | undefined {
  const {
    GOOGLE_CLIENT_ID: clientId,
    GOOGLE_CLIENT_SECRET: clientSecret,
    GOOGLE_REDIRECT_URI: redirectUri,
    GOOGLE_TOKEN_KEY: encodedKey,
  } = Bun.env;
  if (![clientId, clientSecret, redirectUri, encodedKey].some(Boolean)) return;
  if (!clientId || !clientSecret || !redirectUri || !encodedKey) {
    throw new Error(
      "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI and GOOGLE_TOKEN_KEY together, or none of them.",
    );
  }

  const tokenKey = Buffer.from(encodedKey, "base64");
  if (tokenKey.length !== 32 || tokenKey.toString("base64") !== encodedKey) {
    throw new Error("GOOGLE_TOKEN_KEY must be 32 bytes in base64.");
  }

  const url = URL.parse(redirectUri);
  if (
    !url ||
    !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost")) ||
    !url.pathname.endsWith("/calendar/connection/callback") ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "GOOGLE_REDIRECT_URI must be an https URL that ends with /calendar/connection/callback.",
    );
  }

  return { clientId, clientSecret, redirectUri, tokenKey: new Uint8Array(tokenKey) };
}
