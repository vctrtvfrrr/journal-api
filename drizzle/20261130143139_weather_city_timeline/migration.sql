CREATE TABLE "weather_cities" (
	"id" uuid PRIMARY KEY,
	"provider_id" integer NOT NULL UNIQUE,
	"name" text NOT NULL,
	"region" text,
	"country_code" text NOT NULL,
	"latitude" double precision NOT NULL,
	"longitude" double precision NOT NULL,
	"time_zone" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "weather_stays" (
	"start" timestamp with time zone PRIMARY KEY,
	"city_id" uuid NOT NULL,
	CONSTRAINT "weather_stays_start_full_hour" CHECK (date_trunc('hour', "start", 'UTC') = "start")
);
--> statement-breakpoint
ALTER TABLE "weather_stays" ADD CONSTRAINT "weather_stays_city_id_weather_cities_id_fkey" FOREIGN KEY ("city_id") REFERENCES "weather_cities"("id");