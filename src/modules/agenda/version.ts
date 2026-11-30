import * as z from "zod";
import type { CalendarPeriod } from "./period";

const version = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("event"), etag: z.string() }),
  z.strictObject({ kind: z.literal("occurrence"), masterEtag: z.string(), projection: z.string() }),
  z.strictObject({ kind: z.literal("series"), etag: z.string() }),
]);

export type Version = z.infer<typeof version>;

export function encodeVersion(value: Version) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

export function decodeVersion(input: string): Version | undefined {
  if (!/^[a-z0-9_-]+$/i.test(input)) return;
  try {
    return version.safeParse(JSON.parse(Buffer.from(input, "base64url").toString())).data;
  } catch {
    return undefined;
  }
}

export function projectionHash(fields: {
  title: string;
  description: string | null;
  location: string | null;
  period: CalendarPeriod;
}) {
  const { title, description, location, period } = fields;
  return Bun.CryptoHasher.hash(
    "sha256",
    JSON.stringify([
      title,
      description,
      location,
      period.all_day,
      period.start,
      period.end,
      period.all_day ? null : period.time_zone,
    ]),
    "hex",
  );
}
