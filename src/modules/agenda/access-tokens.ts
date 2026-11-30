import type { Clock } from "../../lib/clock";
import type { GoogleCalendarClient } from "./google-calendar";

const EXPIRY_MARGIN_MS = 60_000;

type Connection = { id: string; generation: number; refreshToken: string };
type Token = Awaited<ReturnType<GoogleCalendarClient["refreshAccessToken"]>>;
type Entry = { generation: number; pending?: Promise<Token>; token?: Token };

export type AccessTokens = {
  get(connection: Connection): Promise<string>;
  forget(connectionId: string): void;
};

export function accessTokens(google: GoogleCalendarClient, clock: Clock): AccessTokens {
  const cache = new Map<string, Entry>();

  return {
    async get({ id, generation, refreshToken }) {
      let entry = cache.get(id);
      if (entry && entry.generation > generation) {
        return (await google.refreshAccessToken(refreshToken)).accessToken;
      }
      if (!entry || entry.generation !== generation) {
        entry = { generation };
        cache.set(id, entry);
      }

      if (
        entry.token &&
        entry.token.expiresAt.getTime() - clock.now().getTime() >= EXPIRY_MARGIN_MS
      ) {
        return entry.token.accessToken;
      }

      const current = entry;
      current.pending ??= google.refreshAccessToken(refreshToken).then(
        (token) => {
          current.token = token;
          current.pending = undefined;
          return token;
        },
        (error: unknown) => {
          if (cache.get(id) === current) cache.delete(id);
          throw error;
        },
      );
      return (await current.pending).accessToken;
    },
    forget(id) {
      cache.delete(id);
    },
  };
}
