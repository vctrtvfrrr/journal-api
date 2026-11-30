import { and, eq } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import * as z from "zod";
import type { Schema } from "../../http/json";
import type { AgendaDependencies } from "./agenda";
import {
  type CalendarEventRow,
  type CalendarRow,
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
import { syncCalendarEventsLocked, upsertCalendarEvents } from "./events-sync";
import {
  GoogleGrantRevoked,
  GoogleRejected,
  GoogleUnavailable,
  type GoogleEvent,
  logAgendaError,
} from "./google-calendar";
import { type CalendarAccount, canCreateIn, eventPermissions, toEventValues } from "./google-event";
import { withKeyedLock } from "./keyed-lock";
import {
  calendarAccount,
  eventDetail,
  eventTitle,
  getEventDetail,
  normalizeOccurrenceStart,
  originalOccurrenceStart,
  readEvent,
  recurringEventDetail,
  seriesExceptions,
  seriesPermissions,
} from "./occurrences";
import { type CalendarPeriod, civilDate, eventInstant, eventPeriod, isTimeZone } from "./period";
import { decodeVersion, projectionHash, type Version } from "./version";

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

const editableText = {
  title: eventText(1024).refine((value) => value.length > 0, "Provide a title."),
  description: eventText(8192).nullish(),
  location: eventText(1024).nullish(),
};

export const eventCreationInput = z.strictObject({
  idempotency_key: z.uuidv7(),
  calendar_id: z.uuidv7(),
  ...editableText,
  period: eventPeriodInput,
});

export const eventChangesInput = z
  .strictObject({
    ...editableText,
    title: editableText.title.optional(),
    period: eventPeriodInput.optional(),
  })
  .refine((changes) => Object.keys(changes).length > 0, "Provide at least one change.");

export type WriteFailure = { status: 400 | 404 | 409 | 503; detail: string };

export type EditTarget = {
  id: string;
  scope?: "occurrence" | "series";
  occurrenceStart?: string;
  version: string;
};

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

const EVENT_NOT_FOUND = {
  status: 404,
  detail: "The Event or Occurrence was not found.",
} as const;

const EVENT_CONFLICT = {
  status: 409,
  detail: "The Event changed since it was read.",
} as const;

const EVENT_INELIGIBLE = {
  status: 409,
  detail: "The Event cannot be edited from the Journal.",
} as const;

const INVALID_SCOPE = {
  status: 400,
  detail: "The scope or occurrence_start is invalid for this Event.",
} as const;

function googleChanges({ title, location, description, period }: Schema<"CalendarEventChanges">) {
  const text = { summary: title, location, description };
  if (!period) return text;
  const { start, end } = toGooglePeriod(period);
  // Google merges nested PATCH fields, so clear the other form of the period.
  const clear = period.all_day ? { dateTime: null, timeZone: null } : { date: null };
  return { ...text, start: { ...clear, ...start }, end: { ...clear, ...end } };
}

type EventRecord = NonNullable<Awaited<ReturnType<typeof readEvent>>>;
type EventResource = Pick<CalendarEventRow, "google_id" | "etag">;
type OccurrenceIdentity = Pick<
  CalendarEventRow,
  "series_google_id" | "original_start_date" | "original_start_at"
>;

function resourceMatches(
  values: ReturnType<typeof toEventValues>,
  master: CalendarEventRow,
  originalStart?: string,
) {
  if (originalStart !== undefined) {
    return (
      values.series_google_id === master.google_id &&
      originalOccurrenceStart(values) === originalStart
    );
  }
  return !values.series_google_id && Boolean(values.recurrence) === Boolean(master.recurrence);
}

function availableForWriting(calendar: CalendarRow) {
  return (
    canCreateIn(calendar) && calendar.events_imported_at !== null && !calendar.publish_suspended
  );
}

async function resolveResource(
  getAccess: () => ReturnType<typeof getGoogleAccess>,
  row: EventRecord,
  account: CalendarAccount,
  scope: EditTarget["scope"],
  version: Version | undefined,
  originalStart: string | undefined,
  exceptions: CalendarEventRow[],
): Promise<CalendarEventRow | WriteFailure> {
  const { event: master, calendar } = row;
  if (scope === "series") {
    if (version?.kind !== "series" || version.etag !== master.etag) return EVENT_CONFLICT;
    return seriesPermissions(master, exceptions, calendar, account).can_edit
      ? master
      : EVENT_INELIGIBLE;
  }

  const exception = exceptions.find((event) => originalOccurrenceStart(event) === originalStart);
  if (exception && version?.kind === "occurrence") return EVENT_CONFLICT;
  if (exception?.cancelled || exception?.self_declined) return EVENT_NOT_FOUND;
  if (!originalStart || exception) {
    const event = exception ?? master;
    if (version?.kind !== "event" || version.etag !== event.etag) return EVENT_CONFLICT;
    return eventPermissions(event, calendar, account).can_edit ? event : EVENT_INELIGIBLE;
  }
  if (version?.kind !== "occurrence" || version.masterEtag !== master.etag) return EVENT_CONFLICT;
  if (!eventPermissions(master, calendar, account).can_edit) return EVENT_INELIGIBLE;

  const { google, token } = await getAccess();
  const freshMaster = await google.getEvent(token, calendar.google_id, master.google_id);
  if (freshMaster.id !== master.google_id || freshMaster.etag !== version.masterEtag)
    return EVENT_CONFLICT;
  if (
    !eventPermissions({ ...master, ...toEventValues(calendar, freshMaster) }, calendar, account)
      .can_edit
  )
    return EVENT_INELIGIBLE;

  const instance = await google.findInstance(
    token,
    calendar.google_id,
    master.google_id,
    originalStart,
  );
  if (!instance || instance.status === "cancelled") return EVENT_NOT_FOUND;
  const values = toEventValues(calendar, instance);
  const candidate = { ...master, ...values };
  const period = eventPeriod(candidate);
  if (!resourceMatches(values, master, originalStart) || !period) return EVENT_CONFLICT;
  if (projectionHash({ ...candidate, title: eventTitle(candidate), period }) !== version.projection)
    return EVENT_CONFLICT;
  return eventPermissions(candidate, calendar, account).can_edit ? candidate : EVENT_INELIGIBLE;
}

async function publishCancellation(
  db: BunSQLDatabase,
  { calendar, connection, event: master }: EventRecord,
  resource: EventResource & OccurrenceIdentity,
) {
  return db.transaction(async (tx) => {
    if (!(await lockGoogleConnection(tx, connection))) return false;
    const current = await writableCalendar(tx, connection, calendar.id);
    if (!current || !availableForWriting(current)) return false;
    if (resource.series_google_id) {
      await upsertCalendarEvents(tx, [
        {
          calendar_id: calendar.id,
          google_id: resource.google_id,
          series_google_id: resource.series_google_id,
          original_start_at: resource.original_start_at,
          original_start_date: resource.original_start_date,
          cancelled: true,
          write_confirmed: true,
        },
      ]);
    } else {
      await tx
        .delete(calendarEvents)
        .where(
          and(
            eq(calendarEvents.calendar_id, calendar.id),
            eq(calendarEvents.series_google_id, master.google_id),
          ),
        );
      // Keep the cancellation so a stale Google list cannot restore the Event.
      await tx
        .update(calendarEvents)
        .set({ cancelled: true, write_confirmed: true })
        .where(eq(calendarEvents.id, master.id));
    }
    return true;
  });
}

async function publishUpdate(
  db: BunSQLDatabase,
  row: EventRecord,
  resource: EventResource,
  remote: GoogleEvent,
  originalStart: string | undefined,
  exceptions: CalendarEventRow[],
) {
  if (remote.id !== resource.google_id || !remote.etag) return;
  const { calendar, connection, event: master } = row;
  return db.transaction(async (tx) => {
    if (!(await lockGoogleConnection(tx, connection))) return;
    const current = await writableCalendar(tx, connection, calendar.id);
    if (!current || !availableForWriting(current)) return;

    const values = toEventValues(current, remote);
    const id = originalStart ? Bun.randomUUIDv7() : master.id;
    const saved = { ...master, ...values, id, write_confirmed: true };
    const period = eventPeriod(saved);
    if (values.cancelled || !period || !resourceMatches(values, master, originalStart)) return;
    await upsertCalendarEvents(tx, [saved]);

    const account = await calendarAccount(tx, connection);
    if (originalStart) {
      const remaining = exceptions.filter(
        (event) => originalOccurrenceStart(event) !== originalStart,
      );
      return recurringEventDetail(
        { ...row, calendar: current },
        period,
        account,
        [...remaining, saved],
        { originalStart, exception: saved },
      );
    }
    const updated = { ...row, calendar: current, event: saved };
    return saved.recurrence
      ? recurringEventDetail(updated, period, account, exceptions)
      : eventDetail(updated, period, account);
  });
}

async function missingEvent(db: BunSQLDatabase) {
  const [connected] = await db
    .select({ id: googleConnections.id })
    .from(googleConnections)
    .where(eq(googleConnections.status, "connected"));
  return connected ? EVENT_NOT_FOUND : CONNECTION_CONFLICT;
}

async function refreshRecurringTarget(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  { connection, calendar, event }: EventRecord,
): Promise<EventRecord | WriteFailure> {
  await syncCalendarEventsLocked(db, deps, connection, calendar);
  const latest = await readEvent(db, event.id, false);
  if (!latest) return missingEvent(db);
  if (
    latest.connection.status !== "connected" ||
    latest.connection.generation !== connection.generation
  )
    return CONNECTION_CONFLICT;
  if (!availableForWriting(latest.calendar)) return EVENT_INELIGIBLE;
  if (!latest.event.recurrence) return EVENT_CONFLICT;
  return latest;
}

async function mutateEvent(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  target: EditTarget,
  changes?: Schema<"CalendarEventChanges">,
): Promise<Schema<"CalendarEvent"> | WriteFailure | undefined> {
  if (!deps.google) return CONNECTION_CONFLICT;
  const initial = await readEvent(db, target.id, false);
  if (!initial) return missingEvent(db);

  return withKeyedLock(initial.calendar.id, async () => {
    let row = await readEvent(db, target.id, false);
    if (!row) return missingEvent(db);
    const { calendar, connection } = row;
    if (connection.status !== "connected") return CONNECTION_CONFLICT;
    if (Boolean(target.scope) !== Boolean(row.event.recurrence)) return INVALID_SCOPE;
    const originalStart = normalizeOccurrenceStart(target.occurrenceStart, row.event.all_day);
    if (target.scope === "occurrence" && !originalStart) return INVALID_SCOPE;
    if (!availableForWriting(calendar)) return EVENT_INELIGIBLE;

    const reconcile = (failure: WriteFailure) => {
      deps.sync.request({ force: true });
      return failure;
    };
    let resource: (EventResource & OccurrenceIdentity) | undefined;
    let remote: GoogleEvent | undefined;
    let exceptions: CalendarEventRow[] = [];
    const version = decodeVersion(target.version);
    try {
      if (target.scope === "series") {
        const latest = await refreshRecurringTarget(db, deps, row);
        if ("status" in latest) return latest === EVENT_CONFLICT ? reconcile(latest) : latest;
        row = latest;
      }
      if (row.event.recurrence) exceptions = await seriesExceptions(db, row.event);
      const account = await calendarAccount(db, row.connection);
      const activeConnection = row.connection;
      let access: ReturnType<typeof getGoogleAccess> | undefined;
      const getAccess = () => (access ??= getGoogleAccess(deps, activeConnection));
      const resolved = await resolveResource(
        getAccess,
        row,
        account,
        target.scope,
        version,
        originalStart,
        exceptions,
      );
      if ("status" in resolved)
        return resolved === EVENT_INELIGIBLE ? EVENT_INELIGIBLE : reconcile(resolved);
      if (originalStart && version?.kind === "occurrence") {
        // Check the exception list after reading the live instance and its ETag.
        // The instance itself can have the same Agenda fields as a generated Occurrence.
        const latest = await refreshRecurringTarget(db, deps, row);
        if ("status" in latest) return latest === EVENT_CONFLICT ? reconcile(latest) : latest;
        exceptions = await seriesExceptions(db, latest.event);
        if (
          latest.event.google_id !== row.event.google_id ||
          latest.event.etag !== version.masterEtag ||
          exceptions.some((event) => originalOccurrenceStart(event) === originalStart)
        )
          return reconcile(EVENT_CONFLICT);
        if (
          latest.calendar.access_role !== row.calendar.access_role ||
          !eventPermissions(resolved, latest.calendar, await calendarAccount(db, latest.connection))
            .can_edit
        )
          return EVENT_INELIGIBLE;
        row = latest;
      }
      resource = resolved;
      const { google, token } = await getAccess();
      if (changes) {
        remote = await google.patchEvent(
          token,
          calendar.google_id,
          resource.google_id,
          googleChanges(changes),
          resource.etag!,
        );
      } else {
        await google.deleteEvent(token, calendar.google_id, resource.google_id, resource.etag!);
      }
    } catch (error) {
      if (error instanceof GoogleGrantRevoked) {
        await markGoogleGrantRevoked(db, deps, connection);
        return CONNECTION_CONFLICT;
      }
      if (error instanceof GoogleRejected) {
        if (error.status === 412 || error.status === 409) return reconcile(EVENT_CONFLICT);
        if (error.status === 403) return reconcile(EVENT_INELIGIBLE);
        if (resource && row) {
          try {
            await publishCancellation(db, row, resource);
          } catch (error) {
            logAgendaError(error, 503);
          }
        }
        return reconcile(EVENT_NOT_FOUND);
      }
      if (error instanceof GoogleUnavailable) return reconcile(PROVIDER_UNAVAILABLE);
      throw error;
    }

    try {
      if (remote) {
        const confirmed = await publishUpdate(db, row, resource, remote, originalStart, exceptions);
        return confirmed ?? reconcile(PROVIDER_UNAVAILABLE);
      }
      return (await publishCancellation(db, row, resource))
        ? undefined
        : reconcile(PROVIDER_UNAVAILABLE);
    } catch (error) {
      logAgendaError(error, 503);
      return reconcile(PROVIDER_UNAVAILABLE);
    }
  });
}

export async function updateEvent(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  target: EditTarget,
  changes: Schema<"CalendarEventChanges">,
): Promise<Schema<"CalendarEvent"> | WriteFailure> {
  return (await mutateEvent(db, deps, target, changes)) ?? PROVIDER_UNAVAILABLE;
}

export async function deleteEvent(
  db: BunSQLDatabase,
  deps: AgendaDependencies,
  target: EditTarget,
): Promise<WriteFailure | undefined> {
  const result = await mutateEvent(db, deps, target);
  return result && "status" in result ? result : undefined;
}
