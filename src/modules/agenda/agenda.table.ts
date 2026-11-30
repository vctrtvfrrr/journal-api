import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { devices } from "../devices/devices.table";

export const googleConnectionStatus = pgEnum("google_connection_status", ["connected", "revoked"]);

export const googleConnections = pgTable(
  "google_connections",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    google_sub: text().notNull().unique(),
    account_email: text().notNull(),
    scopes: text().array().notNull(),
    refresh_token: text(),
    status: googleConnectionStatus().notNull(),
    generation: integer().notNull().default(1),
    list_imported_at: timestamp({ withTimezone: true }),
    last_synced_at: timestamp({ withTimezone: true }),
    last_sync_error: text(),
  },
  () => [uniqueIndex("google_connections_singleton").on(sql`(1)`)],
);

export const googleOAuthRequests = pgTable("google_oauth_requests", {
  id: uuid()
    .primaryKey()
    .$defaultFn(() => Bun.randomUUIDv7()),
  state_hash: text().notNull().unique(),
  browser_binding_hash: text().notNull(),
  device_id: uuid()
    .notNull()
    .references(() => devices.id, { onDelete: "cascade" }),
  code_verifier: text().notNull(),
  connection_id: uuid(),
  connection_generation: integer(),
  expires_at: timestamp({ withTimezone: true }).notNull(),
});

export const calendars = pgTable(
  "calendars",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    connection_id: uuid()
      .notNull()
      .references(() => googleConnections.id, { onDelete: "cascade" }),
    google_id: text().notNull(),
    name: text().notNull(),
    color: text().notNull(),
    time_zone: text().notNull(),
    access_role: text().notNull(),
    selected: boolean().notNull().default(false),
    hidden: boolean().notNull().default(false),
    primary: boolean().notNull().default(false),
    events_sync_token: text(),
    events_imported_at: timestamp({ withTimezone: true }),
    publish_suspended: boolean().notNull().default(false),
  },
  (table) => [uniqueIndex("calendars_google_identity").on(table.connection_id, table.google_id)],
);

export const calendarEvents = pgTable(
  "calendar_events",
  {
    id: uuid()
      .primaryKey()
      .$defaultFn(() => Bun.randomUUIDv7()),
    calendar_id: uuid()
      .notNull()
      .references(() => calendars.id, { onDelete: "cascade" }),
    google_id: text().notNull(),
    series_google_id: text(),
    original_start_date: date(),
    original_start_at: timestamp({ withTimezone: true }),
    cancelled: boolean().notNull().default(false),
    title: text(),
    description: text(),
    location: text(),
    all_day: boolean(),
    start_date: date(),
    end_date: date(),
    start_at: timestamp({ withTimezone: true }),
    end_at: timestamp({ withTimezone: true }),
    time_zone: text(),
    recurrence: text().array(),
    html_link: text(),
    etag: text(),
    google_updated_at: timestamp({ withTimezone: true }),
    write_confirmed: boolean().notNull().default(false),
    event_type: text(),
    organizer_self: boolean().notNull().default(false),
    organizer_email: text(),
    has_attendees: boolean().notNull().default(false),
    self_declined: boolean().notNull().default(false),
    details_hidden: boolean().notNull().default(false),
  },
  (table) => [
    uniqueIndex("calendar_events_google_identity").on(table.calendar_id, table.google_id),
    uniqueIndex("calendar_events_series_date")
      .on(table.calendar_id, table.series_google_id, table.original_start_date)
      .where(sql`${table.series_google_id} is not null and ${table.original_start_at} is null`),
    uniqueIndex("calendar_events_series_instant")
      .on(table.calendar_id, table.series_google_id, table.original_start_at)
      .where(sql`${table.series_google_id} is not null and ${table.original_start_at} is not null`),
  ],
);

export const calendarEventCreationStatus = pgEnum("calendar_event_creation_status", [
  "pending",
  "confirmed",
]);

export const calendarEventCreations = pgTable("calendar_event_creations", {
  idempotency_key: uuid().primaryKey(),
  connection_id: uuid()
    .notNull()
    .references(() => googleConnections.id, { onDelete: "cascade" }),
  fingerprint: text().notNull(),
  event_id: uuid().notNull(),
  google_id: text().notNull(),
  calendar_id: uuid().notNull(),
  status: calendarEventCreationStatus().notNull(),
});

export type GoogleConnectionRow = typeof googleConnections.$inferSelect;
export type CalendarRow = typeof calendars.$inferSelect;
export type CalendarEventRow = typeof calendarEvents.$inferSelect;
