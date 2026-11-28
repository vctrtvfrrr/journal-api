CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "projects_name_not_blank" CHECK ("name" ~ '[^[:space:]]'),
	CONSTRAINT "projects_name_length" CHECK (char_length("name") <= 30)
);
--> statement-breakpoint
INSERT INTO "projects" ("id", "name") VALUES ('00000000-0000-7000-8000-000000000001', 'Inbox');--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "project_id" uuid DEFAULT '00000000-0000-7000-8000-000000000001' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "date" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "date_precision" "note_date_precision";--> statement-breakpoint
CREATE UNIQUE INDEX "projects_active_name" ON "projects" (lower("name")) WHERE "deleted_at" is null;--> statement-breakpoint
CREATE INDEX "tasks_project_id_idx" ON "tasks" ("project_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_date_with_precision" CHECK (("date" is null) = ("date_precision" is null));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_date_truncated" CHECK (date_trunc("date_precision"::text, "date") = "date");