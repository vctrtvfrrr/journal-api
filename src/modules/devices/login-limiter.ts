const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60_000;

type Attempt = { retryAfterSeconds: number } | { succeeded: () => void };

export function loginLimiter() {
  const failures = new Map<string, number[]>();

  function recentFailures(client: string, now: number) {
    const recent = (failures.get(client) ?? []).filter((time) => now - time < WINDOW_MS);
    if (recent.length) failures.set(client, recent);
    else failures.delete(client);
    return recent;
  }

  return {
    // The attempt counts as a failure until it succeeds, so concurrent guesses cannot slip past the limit.
    attempt(client: string): Attempt {
      const now = Date.now();
      for (const known of failures.keys()) recentFailures(known, now);

      const recent = recentFailures(client, now);
      if (recent.length >= MAX_FAILURES) {
        const oldestCounted = recent[recent.length - MAX_FAILURES]!;
        return { retryAfterSeconds: Math.ceil((oldestCounted + WINDOW_MS - now) / 1000) };
      }

      failures.set(client, [...recent, now]);
      return {
        succeeded: () => {
          const times = failures.get(client) ?? [];
          const index = times.indexOf(now);
          if (index !== -1) times.splice(index, 1);
          if (!times.length) failures.delete(client);
        },
      };
    },
  };
}

// CF-Connecting-IP is trustworthy only because Traefik admits Cloudflare alone (cf-only).
// Traefik appends the address it received the connection from, so only the last X-Forwarded-For entry is.
export function clientAddress(request: Request, server: Bun.Server<undefined>) {
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  return cloudflare || forwarded || server.requestIP(request)?.address || "unknown";
}
