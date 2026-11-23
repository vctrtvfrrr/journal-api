CREATE TYPE "note_date_precision" AS ENUM('year', 'month', 'day', 'hour', 'minute');--> statement-breakpoint
CREATE TABLE "notebooks" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "notebooks_name_not_blank" CHECK ("name" ~ '[^[:space:]]'),
	CONSTRAINT "notebooks_name_length" CHECK (char_length("name") <= 20)
);
--> statement-breakpoint
CREATE TABLE "notes" (
	"id" uuid PRIMARY KEY,
	"notebook_id" uuid NOT NULL,
	"content" text NOT NULL,
	"date" timestamp NOT NULL,
	"date_precision" "note_date_precision" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "notes_content_not_blank" CHECK ("content" ~ '[^[:space:]]'),
	CONSTRAINT "notes_content_length" CHECK (char_length("content") <= 10000),
	CONSTRAINT "notes_date_truncated" CHECK (date_trunc("date_precision"::text, "date") = "date")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "notebooks_active_name" ON "notebooks" (lower("name")) WHERE "deleted_at" is null;--> statement-breakpoint
CREATE INDEX "notes_timeline" ON "notes" ("notebook_id","date","date_precision","created_at","id") WHERE "deleted_at" is null;--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_notebook_id_notebooks_id_fkey" FOREIGN KEY ("notebook_id") REFERENCES "notebooks"("id");