CREATE TABLE "devices" (
	"id" uuid PRIMARY KEY,
	"name" text NOT NULL,
	"token_hash" text NOT NULL UNIQUE,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "devices_name_not_blank" CHECK ("name" ~ '[^[:space:]]'),
	CONSTRAINT "devices_name_length" CHECK (char_length("name") <= 50)
);
