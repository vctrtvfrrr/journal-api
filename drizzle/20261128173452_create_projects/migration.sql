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
CREATE UNIQUE INDEX "projects_active_name" ON "projects" (lower("name")) WHERE "deleted_at" is null;--> statement-breakpoint
INSERT INTO "projects" ("id", "name") VALUES ('00000000-0000-7000-8000-000000000001', 'Inbox');
