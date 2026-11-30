import { and, eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import * as z from "zod";
import type { Schema } from "../../http/json";
import type { AgendaDependencies } from "./agenda";
import {
  type GoogleConnectionRow,
  calendarEventCreations,
  calendarEvents,
  calendars,
  googleConnections,
} from "./agenda.table";
import {
  type AgendaTransaction,
  getGoogleAccess,
  lockGoogleConnection,
  markGoogleGrantRevoked,
} from "./connection";
import { upsertCalendarEvents } from "./events-sync";
import {
  GoogleGrantRevoked,
  GoogleRejected,
  GoogleUnavailable,
  type GoogleEvent,
  logAgendaError,
} from "./google-calendar";
import { canCreateIn, toEventValues } from "./google-event";
import { withKeyedLock } from "./keyed-lock";
import { calendarAccount, eventDetail, getEventDetail } from "./occurrences";
import { type CalendarPeriod, civilDate, eventInstant, eventPeriod, isTimeZone } from "./period";

const date = z.string().refine((value) => civilDate(value) !== undefined, "Use a civil date.");
const instant = z
  .string()
  .refine((value) => eventInstant(value) !== undefined, "Use a date-time with an offset.");

export const eventPeriodInput = z.discriminatedUnion("all_day", [
  z
    .strictObject({ all_day: z.literal(true), start: date, end: date })
    .refine(({ start, end }) => end > start, { path: ["end"], message: "Must be after start." }),
  z
    .strictObject({
      all_day: z.literal(false),
      start: instant,
      end: instant,
      time_zone: z.string().refine(isTimeZone, "Use an IANA time zone."),
    })
    .refine(
      ({ start, end }) => {
        const from = eventInstant(start);
        const to = eventInstant(end);
        return !from || !to || Temporal.Instant.compare(to, from) > 0;
      },
      { path: ["end"], message: "Must be after start." },
    ),
]);

function eventText(maxLength: number) {
  return z.string().refine((value) => [...value].length <= maxLength, {
    message: `Must have at most ${maxLength} characters.`,
  });
}

export const eventCreationInput = z.strictObject({
  idempotency_key: z.uuidv7(),
  calendar_id: z.uuidv7(),
  title: eventText(1024).refine((value) => value.length > 0, "Provide a title."),
  description: eventText(8192).nullish(),
  location: eventText(1024).nullish(),
  period: eventPeriodInput,
});

export type WriteFailure = { status: 404 | 409 | 503; detail: string };

const CONNECTION_CONFLICT = {
  status: 409,
  detail: "The Google Connection is not connected.",
} as const;

const CALENDAR_CONFLICT = {
  status: 409,
  detail: "The Calendar does not allow new Events.",
} as const;

const KEY_CONFLICT = {
  status: 409,
  detail: "The idempotency key was used for another request.",
} as const;

const PROVIDER_UNAVAILABLE = {
  status: 503,
  detail:
    "Google Calendar is unavailable. The change may have been applied; the Agenda will refresh.",
} as const;

export function googleIdFor(eventId: string) {
  return eventId.replaceAll("-", "").toLowerCase();
}

export function toGooglePeriod(period: CalendarPeriod) {
  return period.all_day
    ? { start: { date: period.start }, end: { date: period.end } }
    : {
        start: { dateTime: period.start, timeZone: period.time_zone },
        end: { dateTime: period.end, timeZone: period.time_zone },
      };
}

function fingerprintFor({
  calendar_id,
  title,
  description,
  location,
  period,
}: Schema<"CalendarEventInput">) {
  // The period schema emits its properties in its declared order.
  const canonicalBody = JSON.stringify({ calendar_id, title, description, location, period });
  return new Bun.CryptoHasher("sha256").update(canonicalBody).digest("hex");
}

async function writableCalendar(
  tx: AgendaTransaction,
  connection: GoogleConnectionRow,
  calendarId: string,
) {
  const [calendar] = await tx
    .select()
    .from(calendars)
    .where(and(eq(calendars.id, calendarId), eq(calendars.connection_id, connection.id)))
    .for("update");
  return calendar && canCreateIn(calendar) ? calendar : undefined;
}

async function reserveCreation(
  db: BunSQLDatabase,
  connection: GoogleConnectionRow,
  input: Schema<"CalendarEventInput">,
) {
  return db.transaction(async (tx) => {
    if (!(await lockGoogleConnection(tx, connection))) return CONNECTION_CONFLICT;
    const fingerprint = fingerprintFor(input);
    const key = eq(calendarEventCreations.idempotency_key, input.idempotency_key);
    const [existing] = await tx.select().from(calendarEventCreations).where(key);
    if (existing && existing.fingerprint !== fingerprint) return KEY_CONFLICT;
    const calendar = await writableCalendar(tx, connection, input.calendar_id);
    if (!calendar) return CALENDAR_CONFLICT;
    if (existing) return { reservation: existing, calendar, retry: true };

    const eventId = Bun.randomUUIDv7();
    const [reservation] = await tx
      .insert(calendarEventCreations)
      .values({
        idempotency_key: input.idempotency_key,
        connection_id: connection.id,
        fingerprint,
        calendar_id: calendar.id,
        event_id: eventId,
        google_id: googleIdFor(eventId),
        status: "pending",
      })
      .returning();
    return { reservation: reservation!, calendar, retry: false };
  });
}

async function writeToGoogle(
  { google, token }: Awaited<ReturnType<typeof getGoogleAccess>>,
  calendarId: string,
  googleId: string,
  input: Schema<"CalendarEventInput">,
  retry: boolean,
): Promise<{ remote: GoogleEvent; status: 200 | 201 }> {
  const get = () => google.getEvent(token, calendarId, googleId);
  if (retry) {
    try {
      return { remote: await get(), status: 200 };
    } catch (error) {
      if (!(error instanceof GoogleRejected) || error.status !== 404) throw error;
    }
  }
  try {
    const remote = await google.insertEvent(token, calendarId, {
      id: googleId,
      summary: input.title,
      description: input.description ?? undefined,
      location: input.location ?? undefined,
      ...toGooglePeriod(input.period),
    });
    return { remote, status: 201 };
  } catch (error) {
    if (!(error instanceof GoogleRejected) || error.status !== 409) throw error;
    try {
      return { remote: await get(), status: 200 };
    } catch (error) {
      if (!(error instanceof GoogleRejected) || error.status !== 404) throw error;
      throw new GoogleUnavailable("Google could not confirm the duplicate Event.");
    }
  }
}

async function publishCreation(
  db: BunSQLDatabase,
  connection: GoogleConnectionRow,
  reservation: typeof calendarEventCreations.$inferSelect,
  remote: GoogleEvent,
) {
  return db.transaction(async (tx) => {
    if (!(await lockGoogleConnection(tx, connection))) return;
    const calendar = await writableCalendar(tx, connection, reservation.calendar_id);
    if (!calendar) return;

    const values = toEventValues(calendar, remote);
    if (values.series_google_id || values.recurrence || values.all_day === null) return;
    await upsertCalendarEvents(tx, [
      { ...values, id: reservation.event_id, write_confirmed: true },
    ]);
    const [event] = await tx
      .select()
      .from(calendarEvents)
      .where(eq(calendarEvents.id, reservation.event_id));
    const period = event && eventPeriod(event);
    if (!event || !period) throw new GoogleUnavailable("Could not publish the confirmed Event.");
    await tx
      .update(calendarEventCreations)
      .set({ status: "confirmed" })
      .where(eq(calendarEventCreations.idempotency_key, reservation.idempotency_key));

    return eventDetail(
      { event, calendar, connection },
      period,
      await calendarAccount(tx, connection),
    );
  });
}

export async function createEvent(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  input: Schema<"CalendarEventInput">,
): Promise<{ status: 200 | 201; event: Schema<"CalendarEvent"> } | WriteFailure> {
  if (!deps.google) return CONNECTION_CONFLICT;

  return withKeyedLock(input.calendar_id.toLowerCase(), async () => {
    const [connection] = await db
      .select()
      .from(googleConnections)
      .where(eq(googleConnections.status, "connected"));
    if (!connection) return CONNECTION_CONFLICT;

    const result = await reserveCreation(db, connection, input);
    if ("detail" in result) return result;
    const { reservation, calendar, retry } = result;
    if (reservation.status === "confirmed") {
      const event = await getEventDetail(db, reservation.event_id, undefined);
      return typeof event === "string" ? KEY_CONFLICT : { status: 200, event };
    }

    function unavailable() {
      deps.sync.request({ force: true });
      return PROVIDER_UNAVAILABLE;
    }

    let write;
    try {
      write = await writeToGoogle(
        await getGoogleAccess(deps, connection),
        calendar.google_id,
        reservation.google_id,
        input,
        retry,
      );
    } catch (error) {
      if (error instanceof GoogleGrantRevoked) {
        await markGoogleGrantRevoked(db, deps, connection);
        return CONNECTION_CONFLICT;
      }
      if (error instanceof GoogleRejected) {
        deps.sync.request({ force: true });
        return CALENDAR_CONFLICT;
      }
      if (error instanceof GoogleUnavailable) return unavailable();
      throw error;
    }

    if (write.remote.id !== reservation.google_id) return unavailable();
    if (write.remote.status === "cancelled") return KEY_CONFLICT;

    try {
      const event = await publishCreation(db, connection, reservation, write.remote);
      return event ? { status: write.status, event } : unavailable();
    } catch (error) {
      logAgendaError(error, 503);
      return unavailable();
    }
  });
}
