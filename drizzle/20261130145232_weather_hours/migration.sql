CREATE TYPE "weather_hour_status" AS ENUM('forecast', 'observed');--> statement-breakpoint
CREATE TABLE "weather_hours" (
	"start" timestamp with time zone PRIMARY KEY,
	"city_id" uuid NOT NULL,
	"status" "weather_hour_status" NOT NULL,
	"temperature_c" double precision,
	"apparent_temperature_c" double precision,
	"weather_code" smallint,
	"precipitation_mm" double precision,
	"precipitation_probability_pct" smallint,
	"wind_speed_kmh" double precision,
	"relative_humidity_pct" smallint,
	CONSTRAINT "weather_hours_start_full_hour" CHECK (date_trunc('hour', "start", 'UTC') = "start")
);
--> statement-breakpoint
ALTER TABLE "weather_hours" ADD CONSTRAINT "weather_hours_city_id_weather_cities_id_fkey" FOREIGN KEY ("city_id") REFERENCES "weather_cities"("id");