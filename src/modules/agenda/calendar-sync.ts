import { and, eq, notInArray, sql } from "drizzle-orm";
import type { BunSQLDatabase } from "drizzle-orm/bun-sql/postgres";
import type { AgendaDependencies } from "./agenda";
import {
  type CalendarRow,
  type GoogleConnectionRow,
  calendars,
  googleConnections,
} from "./agenda.table";
import {
  connectionGeneration,
  getGoogleAccess,
  lockGoogleConnection,
  markGoogleGrantRevoked,
} from "./connection";
import { syncCalendarEvents } from "./events-sync";
import {
  type GoogleCalendarListEntry,
  GoogleGrantRevoked,
  GoogleRejected,
  GoogleUnavailable,
  logAgendaError,
} from "./google-calendar";
import {
  READABLE_CALENDAR_ROLES,
  WRITABLE_CALENDAR_ROLES,
  isCalendarVisible,
} from "./google-event";

const MINIMUM_RUN_INTERVAL_MS = 30_000;
const AUTOMATIC_RUN_INTERVAL_MS = 5 * 60_000;

export type CalendarSync = {
  request(options?: { force?: boolean }): "accepted" | "joined" | "throttled";
  inProgress(): boolean;
  idle(): Promise<void>;
};

type SyncDependencies = Omit<AgendaDependencies, "sync">;

export function calendarSync(db: BunSQLDatabase, deps: SyncDependencies): CalendarSync {
  let active: Promise<void> | undefined;
  let lastAccepted = -Infinity;
  let rerun = false;

  async function run() {
    do {
      rerun = false;
      lastAccepted = deps.clock.now().getTime();
      try {
        await runCalendarCycle(db, deps);
      } catch (error) {
        logAgendaError(error, 500);
      }
    } while (rerun);
    active = undefined;
  }

  return {
    request({ force = false } = {}) {
      if (active) {
        // A reconnect or write reconciliation can request a cycle for work the active run missed.
        rerun ||= force;
        return "joined";
      }
      if (!force && deps.clock.now().getTime() - lastAccepted < MINIMUM_RUN_INTERVAL_MS) {
        return "throttled";
      }
      active = run();
      return "accepted";
    },
    inProgress: () => active !== undefined,
    async idle() {
      await active;
    },
  };
}

export function scheduleCalendarSync(sync: CalendarSync) {
  const runIfIdle = () => {
    if (!sync.inProgress()) sync.request({ force: true });
  };
  runIfIdle();
  setInterval(runIfIdle, AUTOMATIC_RUN_INTERVAL_MS);
}

async function runCalendarCycle(db: BunSQLDatabase, deps: SyncDependencies) {
  if (!deps.google) return;
  const [connection] = await db
    .select()
    .from(googleConnections)
    .where(eq(googleConnections.status, "connected"));
  if (!connection) return;

  try {
    const calendarsToImport = await runCalendarListSync(db, deps, connection);
    let failure: unknown;
    for (const calendar of calendarsToImport) {
      try {
        await syncCalendarEvents(db, deps, connection, calendar);
      } catch (error) {
        if (error instanceof GoogleGrantRevoked) throw error;
        failure ??= error;
      }
    }
    if (failure) throw failure;
    await db
      .update(googleConnections)
      .set({ last_synced_at: deps.clock.now(), last_sync_error: null })
      .where(connectionGeneration(connection));
  } catch (error) {
    if (error instanceof GoogleGrantRevoked) {
      await markGoogleGrantRevoked(db, deps, connection);
      return;
    }
    const status =
      error instanceof GoogleRejected
        ? error.status
        : error instanceof GoogleUnavailable
          ? 503
          : 500;
    logAgendaError(error, status);
    await db
      .update(googleConnections)
      .set({ last_sync_error: "Google Calendar synchronization failed." })
      .where(connectionGeneration(connection));
  }
}

function calendarValues(connection: GoogleConnectionRow, entry: GoogleCalendarListEntry) {
  return {
    connection_id: connection.id,
    google_id: entry.id,
    name: entry.summaryOverride ?? entry.summary ?? "",
    color: /^#[a-f0-9]{6}$/i.test(entry.backgroundColor ?? "")
      ? entry.backgroundColor!.toLowerCase()
      : "#1a73e8",
    time_zone: entry.timeZone ?? "UTC",
    access_role: entry.accessRole!,
    selected: entry.selected === true,
    hidden: entry.hidden === true,
    primary: entry.primary === true,
  };
}

async function runCalendarListSync(
  db: BunSQLDatabase,
  deps: SyncDependencies,
  connection: GoogleConnectionRow,
) {
  const { google, token } = await getGoogleAccess(deps, connection);
  const entries = new Map<string, GoogleCalendarListEntry>();
  const seen = new Set<string>();
  let pageToken: string | undefined;
  do {
    const page = await google.listCalendarList(token, pageToken);
    for (const entry of page.items) {
      if (
        !entry.deleted &&
        entry.accessRole &&
        READABLE_CALENDAR_ROLES.includes(entry.accessRole)
      ) {
        entries.set(entry.id, entry);
      } else {
        entries.delete(entry.id);
      }
    }
    pageToken = page.nextPageToken;
    if (pageToken) {
      if (seen.has(pageToken)) throw new GoogleUnavailable("Google repeated a CalendarList page.");
      seen.add(pageToken);
    }
  } while (pageToken);

  return db.transaction(async (tx): Promise<CalendarRow[]> => {
    if (!(await lockGoogleConnection(tx, connection))) return [];
    const ids = [...entries.keys()];
    await tx
      .delete(calendars)
      .where(
        and(
          eq(calendars.connection_id, connection.id),
          ids.length ? notInArray(calendars.google_id, ids) : undefined,
        ),
      );

    const writableRoles = sql.join(
      WRITABLE_CALENDAR_ROLES.map((role) => sql`${role}`),
      sql`, `,
    );
    // When privileges shrink, hide the previous copy until a fresh import applies the new access.
    const downgraded = sql`${calendars.access_role} <> excluded.access_role and
      ((${calendars.access_role} in (${writableRoles}) and excluded.access_role = 'reader') or
        (${calendars.access_role} in ('owner', 'writer') and excluded.access_role = 'writerWithoutPrivateAccess'))`;
    const rows = entries.size
      ? await tx
          .insert(calendars)
          .values([...entries.values()].map((entry) => calendarValues(connection, entry)))
          .onConflictDoUpdate({
            target: [calendars.connection_id, calendars.google_id],
            set: {
              name: sql`excluded.name`,
              color: sql`excluded.color`,
              time_zone: sql`excluded.time_zone`,
              access_role: sql`excluded.access_role`,
              selected: sql`excluded.selected`,
              hidden: sql`excluded.hidden`,
              primary: sql`excluded.primary`,
              events_sync_token: sql`case when ${downgraded} then null else ${calendars.events_sync_token} end`,
              publish_suspended: sql`${calendars.publish_suspended} or (${downgraded})`,
            },
          })
          .returning()
      : [];
    await tx
      .update(googleConnections)
      .set({ list_imported_at: deps.clock.now() })
      .where(connectionGeneration(connection));
    return rows.filter(isCalendarVisible);
  });
}
