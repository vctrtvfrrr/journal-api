CREATE TYPE "task_status" AS ENUM('todo', 'doing', 'done');--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY,
	"title" text NOT NULL,
	"description" text,
	"status" "task_status" DEFAULT 'todo'::"task_status" NOT NULL,
	"priority" smallint DEFAULT 3 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "tasks_title_not_blank" CHECK ("title" ~ '[^[:space:]]'),
	CONSTRAINT "tasks_title_length" CHECK (char_length("title") <= 200),
	CONSTRAINT "tasks_description_length" CHECK (char_length("description") <= 10000),
	CONSTRAINT "tasks_priority_range" CHECK ("priority" between 1 and 5)
);
