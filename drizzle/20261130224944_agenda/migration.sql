CREATE TYPE "calendar_event_creation_status" AS ENUM('pending', 'confirmed');--> statement-breakpoint
CREATE TYPE "google_connection_status" AS ENUM('connected', 'revoked');--> statement-breakpoint
CREATE TABLE "calendar_event_creations" (
	"idempotency_key" uuid PRIMARY KEY,
	"connection_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"event_id" uuid NOT NULL,
	"google_id" text NOT NULL,
	"calendar_id" uuid NOT NULL,
	"status" "calendar_event_creation_status" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calendar_events" (
	"id" uuid PRIMARY KEY,
	"calendar_id" uuid NOT NULL,
	"google_id" text NOT NULL,
	"series_google_id" text,
	"original_start_date" date,
	"original_start_at" timestamp with time zone,
	"cancelled" boolean DEFAULT false NOT NULL,
	"title" text,
	"description" text,
	"location" text,
	"all_day" boolean,
	"start_date" date,
	"end_date" date,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"time_zone" text,
	"recurrence" text[],
	"html_link" text,
	"etag" text,
	"google_updated_at" timestamp with time zone,
	"event_type" text,
	"organizer_self" boolean DEFAULT false NOT NULL,
	"organizer_email" text,
	"has_attendees" boolean DEFAULT false NOT NULL,
	"self_declined" boolean DEFAULT false NOT NULL,
	"details_hidden" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calendars" (
	"id" uuid PRIMARY KEY,
	"connection_id" uuid NOT NULL,
	"google_id" text NOT NULL,
	"name" text NOT NULL,
	"color" text NOT NULL,
	"time_zone" text NOT NULL,
	"access_role" text NOT NULL,
	"selected" boolean DEFAULT false NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"primary" boolean DEFAULT false NOT NULL,
	"events_sync_token" text,
	"events_imported_at" timestamp with time zone,
	"publish_suspended" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "google_connections" (
	"id" uuid PRIMARY KEY,
	"google_sub" text NOT NULL UNIQUE,
	"account_email" text NOT NULL,
	"scopes" text[] NOT NULL,
	"refresh_token" text,
	"status" "google_connection_status" NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"list_imported_at" timestamp with time zone,
	"last_synced_at" timestamp with time zone,
	"last_sync_error" text
);
--> statement-breakpoint
CREATE TABLE "google_oauth_requests" (
	"id" uuid PRIMARY KEY,
	"state_hash" text NOT NULL UNIQUE,
	"browser_binding_hash" text NOT NULL,
	"device_id" uuid NOT NULL,
	"code_verifier" text NOT NULL,
	"connection_id" uuid,
	"connection_generation" integer,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_events_google_identity" ON "calendar_events" ("calendar_id","google_id");--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_events_series_date" ON "calendar_events" ("calendar_id","series_google_id","original_start_date") WHERE "series_google_id" is not null and "original_start_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "calendar_events_series_instant" ON "calendar_events" ("calendar_id","series_google_id","original_start_at") WHERE "series_google_id" is not null and "original_start_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "calendars_google_identity" ON "calendars" ("connection_id","google_id");--> statement-breakpoint
CREATE UNIQUE INDEX "google_connections_singleton" ON "google_connections" ((1));--> statement-breakpoint
ALTER TABLE "calendar_event_creations" ADD CONSTRAINT "calendar_event_creations_hNCRRisepLIp_fkey" FOREIGN KEY ("connection_id") REFERENCES "google_connections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_calendar_id_calendars_id_fkey" FOREIGN KEY ("calendar_id") REFERENCES "calendars"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "calendars" ADD CONSTRAINT "calendars_connection_id_google_connections_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "google_connections"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "google_oauth_requests" ADD CONSTRAINT "google_oauth_requests_device_id_devices_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE CASCADE;