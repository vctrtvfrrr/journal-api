CREATE TYPE "rhythm_direction" AS ENUM('good', 'bad');--> statement-breakpoint
CREATE TYPE "rhythm_kind" AS ENUM('check', 'counter', 'scale', 'tag');--> statement-breakpoint
CREATE TYPE "rhythm_target_period" AS ENUM('day', 'week', 'month', 'quarter', 'semester', 'year');--> statement-breakpoint
CREATE TABLE "rhythm_ended_periods" (
	"rhythm_id" uuid,
	"starts_on" date,
	"ends_on" date,
	CONSTRAINT "rhythm_ended_periods_pkey" PRIMARY KEY("rhythm_id","starts_on"),
	CONSTRAINT "rhythm_ended_periods_interval" CHECK ("starts_on" <= "ends_on")
);
--> statement-breakpoint
CREATE TABLE "rhythm_entries" (
	"rhythm_id" uuid,
	"date" date,
	"type" "rhythm_kind" NOT NULL,
	"amount_milli" bigint,
	"level_id" uuid,
	CONSTRAINT "rhythm_entries_pkey" PRIMARY KEY("rhythm_id","date"),
	CONSTRAINT "rhythm_entries_rhythm_id_date_type_unique" UNIQUE("rhythm_id","date","type"),
	CONSTRAINT "rhythm_entries_amount_by_kind" CHECK (("type" = 'counter') = ("amount_milli" is not null)),
	CONSTRAINT "rhythm_entries_level_by_kind" CHECK (("type" = 'scale') = ("level_id" is not null)),
	CONSTRAINT "rhythm_entries_amount_range" CHECK ("amount_milli" between 1 and 999999999999)
);
--> statement-breakpoint
CREATE TABLE "rhythm_marks" (
	"rhythm_id" uuid,
	"date" date,
	"type" "rhythm_kind" DEFAULT 'tag'::"rhythm_kind" NOT NULL,
	"value_id" uuid,
	"count" integer NOT NULL,
	CONSTRAINT "rhythm_marks_pkey" PRIMARY KEY("rhythm_id","date","value_id"),
	CONSTRAINT "rhythm_marks_tag_only" CHECK ("type" = 'tag'),
	CONSTRAINT "rhythm_marks_count_positive" CHECK ("count" > 0)
);
--> statement-breakpoint
CREATE TABLE "rhythm_notes" (
	"rhythm_id" uuid,
	"date" date,
	"text" text NOT NULL,
	CONSTRAINT "rhythm_notes_pkey" PRIMARY KEY("rhythm_id","date"),
	CONSTRAINT "rhythm_notes_text_length" CHECK (char_length("text") between 1 and 500)
);
--> statement-breakpoint
CREATE TABLE "rhythm_pauses" (
	"rhythm_id" uuid,
	"id" uuid,
	"starts_on" date NOT NULL,
	"ends_on" date NOT NULL,
	CONSTRAINT "rhythm_pauses_pkey" PRIMARY KEY("rhythm_id","id"),
	CONSTRAINT "rhythm_pauses_interval" CHECK ("starts_on" <= "ends_on")
);
--> statement-breakpoint
CREATE TABLE "rhythm_values" (
	"rhythm_id" uuid,
	"kind" "rhythm_kind" NOT NULL,
	"id" uuid,
	"label" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "rhythm_values_pkey" PRIMARY KEY("rhythm_id","id"),
	CONSTRAINT "rhythm_values_rhythm_id_position_unique" UNIQUE("rhythm_id","position"),
	CONSTRAINT "rhythm_values_catalog_kind" CHECK ("kind" in ('scale', 'tag')),
	CONSTRAINT "rhythm_values_label_length" CHECK (char_length("label") between 1 and 20),
	CONSTRAINT "rhythm_values_position_positive" CHECK ("position" > 0)
);
--> statement-breakpoint
CREATE TABLE "rhythm_versions" (
	"rhythm_id" uuid,
	"starts_on" date,
	"kind" "rhythm_kind" NOT NULL,
	"direction" "rhythm_direction",
	"target_milli" bigint,
	"target_level_id" uuid,
	"target_period" "rhythm_target_period",
	"schedule" jsonb,
	"step_milli" bigint,
	CONSTRAINT "rhythm_versions_pkey" PRIMARY KEY("rhythm_id","starts_on"),
	CONSTRAINT "rhythm_versions_direction_by_kind" CHECK (("kind" = 'tag') = ("direction" is null)),
	CONSTRAINT "rhythm_versions_step_by_kind" CHECK (("kind" = 'counter') = ("step_milli" is not null)),
	CONSTRAINT "rhythm_versions_step_range" CHECK ("step_milli" between 1 and 999999999999),
	CONSTRAINT "rhythm_versions_target_range" CHECK ("target_milli" between 0 and 999999999999),
	CONSTRAINT "rhythm_versions_target_shape" CHECK (("target_period" is null and "target_milli" is null and "target_level_id" is null)
        or ("target_period" is not null and (
          ("kind" = 'scale' and "target_period" = 'day' and "target_level_id" is not null and "target_milli" is null)
          or ("kind" <> 'scale' and "target_level_id" is null and "target_milli" is not null)
        ))),
	CONSTRAINT "rhythm_versions_target_amount_by_kind" CHECK ("target_milli" is null or (
        ("kind" = 'counter' and "target_milli" > 0)
        or ("kind" = 'tag' and "target_milli" > 0 and "target_milli" % 1000 = 0)
        or ("kind" = 'check' and "target_milli" % 1000 = 0
          and ("target_milli" > 0 or "direction" = 'bad')
          and ("target_period" <> 'day' or "target_milli" <= 1000))
      ))
);
--> statement-breakpoint
CREATE TABLE "rhythms" (
	"id" uuid PRIMARY KEY,
	"kind" "rhythm_kind" NOT NULL,
	"name" text NOT NULL,
	"unit_singular" text,
	"unit_plural" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rhythms_id_kind_unique" UNIQUE("id","kind"),
	CONSTRAINT "rhythms_name_length" CHECK (char_length("name") between 1 and 40),
	CONSTRAINT "rhythms_counter_unit" CHECK (("kind" = 'counter' and "unit_singular" is not null and "unit_plural" is not null)
        or ("kind" <> 'counter' and "unit_singular" is null and "unit_plural" is null)),
	CONSTRAINT "rhythms_unit_label_length" CHECK (char_length("unit_singular") between 1 and 20 and char_length("unit_plural") between 1 and 20)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "rhythm_ended_periods_one_open" ON "rhythm_ended_periods" ("rhythm_id") WHERE "ends_on" is null;--> statement-breakpoint
CREATE INDEX "rhythm_pauses_rhythm_id_starts_on_index" ON "rhythm_pauses" ("rhythm_id","starts_on");--> statement-breakpoint
ALTER TABLE "rhythm_ended_periods" ADD CONSTRAINT "rhythm_ended_periods_rhythm_id_rhythms_id_fkey" FOREIGN KEY ("rhythm_id") REFERENCES "rhythms"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "rhythm_entries" ADD CONSTRAINT "rhythm_entries_rhythm_id_type_rhythms_id_kind_fkey" FOREIGN KEY ("rhythm_id","type") REFERENCES "rhythms"("id","kind") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "rhythm_entries" ADD CONSTRAINT "rhythm_entries_lD0DOp4ccQbs_fkey" FOREIGN KEY ("rhythm_id","level_id") REFERENCES "rhythm_values"("rhythm_id","id");--> statement-breakpoint
ALTER TABLE "rhythm_marks" ADD CONSTRAINT "rhythm_marks_bXi7axKMFlyl_fkey" FOREIGN KEY ("rhythm_id","date","type") REFERENCES "rhythm_entries"("rhythm_id","date","type") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "rhythm_marks" ADD CONSTRAINT "rhythm_marks_rhythm_id_value_id_rhythm_values_rhythm_id_id_fkey" FOREIGN KEY ("rhythm_id","value_id") REFERENCES "rhythm_values"("rhythm_id","id");--> statement-breakpoint
ALTER TABLE "rhythm_notes" ADD CONSTRAINT "rhythm_notes_rhythm_id_rhythms_id_fkey" FOREIGN KEY ("rhythm_id") REFERENCES "rhythms"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "rhythm_pauses" ADD CONSTRAINT "rhythm_pauses_rhythm_id_rhythms_id_fkey" FOREIGN KEY ("rhythm_id") REFERENCES "rhythms"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "rhythm_values" ADD CONSTRAINT "rhythm_values_rhythm_id_kind_rhythms_id_kind_fkey" FOREIGN KEY ("rhythm_id","kind") REFERENCES "rhythms"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "rhythm_versions" ADD CONSTRAINT "rhythm_versions_rhythm_id_kind_rhythms_id_kind_fkey" FOREIGN KEY ("rhythm_id","kind") REFERENCES "rhythms"("id","kind") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "rhythm_versions" ADD CONSTRAINT "rhythm_versions_He2tfjjLPtxV_fkey" FOREIGN KEY ("rhythm_id","target_level_id") REFERENCES "rhythm_values"("rhythm_id","id");