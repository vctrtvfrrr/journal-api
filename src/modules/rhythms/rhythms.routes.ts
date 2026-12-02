import { eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import { readBody } from "../../http/body";
import { json, type Schema } from "../../http/json";
import { problem } from "../../http/problem";
import type { Routes } from "../../http/routing";
import type { Clock } from "../../lib/clock";
import {
  catalogSizeError,
  rejectedConfiguration,
  rhythmChanges,
  rhythmDate,
  rhythmId,
  rhythmInput,
  versionFieldsFor,
  versionInput,
} from "./rhythm-input";
import {
  readRhythms,
  rhythmNotFound,
  rhythmResponse,
  touchRhythm,
  withLockedRhythm,
} from "./rhythm-store";
import { deleteRhythmVersion, hasRhythmRecordings, updateRhythm } from "./rhythm-writes";
import { rhythms, rhythmValues, rhythmVersions } from "./rhythms.table";

export { rhythmId } from "./rhythm-input";

const readSnapshot = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

function parseRhythmId(value: unknown) {
  const id = rhythmId.safeParse(value);
  return id.success ? id.data : problem(400, "Rhythm ID must be a UUIDv7.");
}

function parseVersionDate(value: unknown) {
  const date = rhythmDate.safeParse(value);
  return date.success ? date.data : problem(400, "Version start must be a Civil Date.");
}

export function rhythmRoutes(db: BunSQLDatabase, clock: Clock): Routes {
  return {
    "/rhythms": {
      GET: () =>
        db.transaction(async (tx) => json<Schema<"Rhythm">[]>(await readRhythms(tx)), readSnapshot),
      POST: async (request) => {
        const body = await readBody(request, rhythmInput);
        if (body instanceof Response) return body;

        const { name, kind, starts_on, counter_unit } = body;
        const error = catalogSizeError(kind, body.values?.length);
        if (error) return error;
        if ((kind === "counter") !== (counter_unit !== undefined)) {
          return rejectedConfiguration(
            "#/counter_unit",
            kind === "counter"
              ? "Counter requires unit labels."
              : "Unit labels are available only for Counter.",
          );
        }

        const id = Bun.randomUUIDv7();
        const values = (body.values ?? []).map((label, index) => ({
          rhythm_id: id,
          kind,
          id: Bun.randomUUIDv7(),
          label,
          position: index + 1,
        }));
        const { target_level_position, ...input } = body.version ?? {};
        const target_level_id =
          target_level_position === undefined ? undefined : values[target_level_position - 1]?.id;
        if (target_level_position !== undefined && target_level_id === undefined) {
          return rejectedConfiguration(
            "#/version/target_level_position",
            "The Target position does not select a level.",
          );
        }
        const version = versionFieldsFor(
          kind,
          starts_on,
          { ...input, target_level_id },
          new Set(values.map(({ id }) => id)),
          true,
        );
        if (version instanceof Response) return version;
        const now = clock.now();

        return db.transaction(async (tx) => {
          await tx.insert(rhythms).values({
            id,
            kind,
            name,
            unit_singular: counter_unit?.singular,
            unit_plural: counter_unit?.plural ?? counter_unit?.singular,
            created_at: now,
            updated_at: now,
          });
          if (values.length > 0) await tx.insert(rhythmValues).values(values);
          await tx.insert(rhythmVersions).values({ rhythm_id: id, ...version });
          return rhythmResponse(tx, id, { status: 201, headers: { location: `/rhythms/${id}` } });
        });
      },
    },
    "/rhythms/:id": {
      GET: async ({ params }) => {
        const id = parseRhythmId(params.id);
        if (id instanceof Response) return id;
        return db.transaction(async (tx) => {
          const [rhythm] = await readRhythms(tx, id);
          return rhythm ? json<Schema<"Rhythm">>(rhythm) : rhythmNotFound(id);
        }, readSnapshot);
      },
      PATCH: async (request) => {
        const id = parseRhythmId(request.params.id);
        if (id instanceof Response) return id;
        const body = await readBody(request, rhythmChanges);
        if (body instanceof Response) return body;

        return withLockedRhythm(db, id, (tx, rhythm) => updateRhythm(tx, rhythm, body, clock));
      },
      DELETE: async ({ params }) => {
        const id = parseRhythmId(params.id);
        if (id instanceof Response) return id;
        return withLockedRhythm(db, id, async (tx) => {
          if (await hasRhythmRecordings(tx, id)) {
            return problem(409, "A Rhythm with Entries or Notes cannot be deleted.");
          }
          await tx.delete(rhythms).where(eq(rhythms.id, id));
          return new Response(null, { status: 204 });
        });
      },
    },
    "/rhythms/:id/versions/:starts_on": {
      PUT: async (request) => {
        const id = parseRhythmId(request.params.id);
        if (id instanceof Response) return id;
        const startsOn = parseVersionDate(request.params.starts_on);
        if (startsOn instanceof Response) return startsOn;
        const body = await readBody(request, versionInput);
        if (body instanceof Response) return body;

        return withLockedRhythm(db, id, async (tx, rhythm) => {
          const values =
            body.target_level_id === undefined
              ? []
              : await tx
                  .select({ id: rhythmValues.id })
                  .from(rhythmValues)
                  .where(eq(rhythmValues.rhythm_id, id));
          const version = versionFieldsFor(
            rhythm.kind,
            startsOn,
            body,
            new Set(values.map(({ id }) => id)),
          );
          if (version instanceof Response) return version;

          await tx
            .insert(rhythmVersions)
            .values({ rhythm_id: id, ...version })
            .onConflictDoUpdate({
              target: [rhythmVersions.rhythm_id, rhythmVersions.starts_on],
              set: version,
            });
          await touchRhythm(tx, id, clock);
          return rhythmResponse(tx, id);
        });
      },
      DELETE: async ({ params }) => {
        const id = parseRhythmId(params.id);
        if (id instanceof Response) return id;
        const startsOn = parseVersionDate(params.starts_on);
        if (startsOn instanceof Response) return startsOn;
        return withLockedRhythm(db, id, (tx) => deleteRhythmVersion(tx, id, startsOn, clock));
      },
    },
  };
}
