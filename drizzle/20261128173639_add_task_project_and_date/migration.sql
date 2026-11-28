ALTER TABLE "tasks" ADD COLUMN "project_id" uuid DEFAULT '00000000-0000-7000-8000-000000000001' NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "date" timestamp;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "date_precision" "date_precision";--> statement-breakpoint
CREATE INDEX "tasks_project_id_idx" ON "tasks" ("project_id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_date_with_precision" CHECK (("date" is null) = ("date_precision" is null));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_date_truncated" CHECK (date_trunc("date_precision"::text, "date") = "date");