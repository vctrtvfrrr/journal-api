import { expect, test } from "bun:test";
import { type TestServer, withServer } from "../../../test/api";

const HOUR = 60 * 60 * 1000;

const joinville = {
  id: 3459712,
  name: "Joinville",
  admin1: "Santa Catarina",
  country_code: "BR",
  latitude: -26.30444,
  longitude: -48.84556,
  timezone: "America/Sao_Paulo",
};
const newYork = {
  id: 5128581,
  name: "New York",
  admin1: "New York",
  country_code: "US",
  latitude: 40.71427,
  longitude: -74.00597,
  timezone: "America/New_York",
};
const kolkata = {
  id: 1275004,
  name: "Kolkata",
  admin1: "West Bengal",
  country_code: "IN",
  latitude: 22.56263,
  longitude: 88.36304,
  timezone: "Asia/Kolkata",
};

type Place = typeof joinville;
type Source = "forecast" | "archive";

/**
 * Answers every Open-Meteo sample at UTC hour `h` with values derived from `h`, so a test can
 * tell which source and which sample filled an hour.
 */
function weatherProvider({
  failing = [] as Source[],
  shift = 0,
}: { failing?: Source[]; shift?: number } = {}) {
  return (url: URL) => {
    if (url.hostname.startsWith("geocoding")) {
      return Response.json({ results: [joinville, newYork, kolkata] });
    }
    const source: Source = url.hostname.startsWith("archive") ? "archive" : "forecast";
    if (failing.includes(source)) return new Response(null, { status: 503 });

    const params = url.searchParams;
    const first =
      source === "archive"
        ? Date.parse(`${params.get("start_date")}T00:00Z`)
        : Date.parse(`${params.get("start_hour")}Z`);
    const last =
      source === "archive"
        ? Date.parse(`${params.get("end_date")}T23:00Z`)
        : Date.parse(`${params.get("end_hour")}Z`);
    const samples: number[] = [];
    for (let at = first; at <= last; at += HOUR) samples.push(new Date(at).getUTCHours());

    const series = (value: (h: number) => number) => samples.map(value);
    const variables = params.get("hourly")!.split(",");
    const hourly: Record<string, unknown[]> = {
      time: samples.map((_, index) => new Date(first + index * HOUR).toISOString().slice(0, 16)),
    };
    const values: Record<string, unknown[]> = {
      temperature_2m: series((h) => h + (source === "archive" ? 0.5 : 0) + shift),
      apparent_temperature: series((h) => h + 1),
      weather_code: series(() => (source === "archive" ? 3 : 1)),
      precipitation: series((h) => h / 10),
      wind_speed_10m: series(() => 10),
      relative_humidity_2m: series(() => 50),
      precipitation_probability: series((h) => h),
    };
    for (const name of variables) hourly[name] = values[name]!;
    return Response.json({ latitude: 0, longitude: 0, timezone: "GMT", hourly });
  };
}

function forecastValues(start: string) {
  const h = new Date(start).getUTCHours();
  return {
    temperature_c: h,
    apparent_temperature_c: h + 1,
    weather_code: 1,
    precipitation_mm: ((h + 1) % 24) / 10,
    precipitation_probability_pct: h,
    wind_speed_kmh: 10,
    relative_humidity_pct: 50,
  };
}

function observedValues(start: string, shift = 0) {
  const h = new Date(start).getUTCHours();
  return {
    temperature_c: h + 0.5 + shift,
    apparent_temperature_c: h + 1,
    weather_code: 3,
    precipitation_mm: ((h + 1) % 24) / 10,
    precipitation_probability_pct: null,
    wind_speed_kmh: 10,
    relative_humidity_pct: 50,
  };
}

async function moveTo(server: TestServer, place: Place, at: string) {
  server.clock.set(at);
  server.openMeteo.respondWith(weatherProvider());
  const { data } = await server.api.GET("/weather/cities", {
    params: { query: { q: place.name } },
  });
  const city = data!.find(({ name }) => name === place.name)!;
  await server.api.POST("/weather/city-change", { body: { city_id: city.id } });
  return city;
}

async function day(server: TestServer, date: string) {
  const { data, response } = await server.api.GET("/weather/days/{date}", {
    params: { path: { date } },
  });
  expect(response.status).toBe(200);
  return data!;
}

async function hourAt(server: TestServer, date: string, start: string) {
  return (await day(server, date)).hours.find((hour) => hour.start === start)!;
}

function weatherRequests(server: TestServer, source: Source) {
  return server.openMeteo.requests.filter((url) =>
    url.hostname.startsWith(source === "archive" ? "archive" : "api"),
  );
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}

function expectContiguousHours(hours: { start: string; end: string }[], from: string, to: string) {
  expect(hours[0]!.start).toBe(from);
  expect(hours.at(-1)!.end).toBe(to);
  for (const [index, hour] of hours.entries()) {
    expect(Date.parse(hour.end) - Date.parse(hour.start)).toBe(HOUR);
    if (index > 0) expect(hour.start).toBe(hours[index - 1]!.end);
  }
}

test("returns a UTC day of hours without a city before the first Stay", async () => {
  await withServer(async (server) => {
    server.clock.set("2026-11-30T15:40:00Z");

    const today = await day(server, "today");
    expect(today).toMatchObject({
      date: "2026-11-30",
      time_zone: "UTC",
      start: "2026-11-30T00:00:00.000Z",
      end: "2026-12-01T00:00:00.000Z",
      current_hour: "2026-11-30T15:00:00.000Z",
    });
    expect(today.hours).toHaveLength(24);
    expectContiguousHours(today.hours, today.start, today.end);
    for (const hour of today.hours) {
      expect(hour).toMatchObject({ city: null, status: null, values: null });
    }

    expect((await day(server, "2026-11-29")).current_hour).toBeNull();
  });
});

test("rejects a date that is not today or a calendar date", async () => {
  await withServer(async (server) => {
    for (const date of ["2026-02-30", "2026-13-01", "2026-11-31", "Today", "tomorrow"]) {
      const { response } = await server.api.GET("/weather/days/{date}", {
        params: { path: { date } },
      });
      expect(response.status).toBe(400);
    }
    expect((await day(server, "2024-02-29")).date).toBe("2024-02-29");
  });
});

test("forecasts the remaining hours of today for the city of each hour", async () => {
  await withServer(async (server) => {
    const city = await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    await server.runWeatherCycle();

    const [request] = weatherRequests(server, "forecast");
    expect(weatherRequests(server, "forecast")).toHaveLength(1);
    expect(Object.fromEntries(request!.searchParams)).toEqual({
      latitude: String(joinville.latitude),
      longitude: String(joinville.longitude),
      hourly:
        "temperature_2m,apparent_temperature,weather_code,precipitation,wind_speed_10m,relative_humidity_2m,precipitation_probability",
      timezone: "GMT",
      start_hour: "2026-11-30T16:00",
      end_hour: "2026-12-01T03:00",
    });

    const today = await day(server, "today");
    expect(today).toMatchObject({
      time_zone: "UTC",
      start: "2026-11-30T00:00:00.000Z",
      end: "2026-12-01T03:00:00.000Z",
    });
    for (const hour of today.hours.slice(0, 16)) {
      expect(hour).toMatchObject({ city: null, status: null, values: null });
    }
    for (const hour of today.hours.slice(16)) {
      expect(hour).toEqual({
        start: hour.start,
        end: hour.end,
        city,
        status: "forecast",
        values: forecastValues(hour.start),
      });
    }
  });
});

test("uses the time zone of the city at the first midnight of the day", async () => {
  await withServer(async (server) => {
    const city = await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    server.clock.set("2026-12-02T01:30:00Z");

    const today = await day(server, "today");
    expect(today).toMatchObject({
      date: "2026-12-01",
      time_zone: "America/Sao_Paulo",
      start: "2026-12-01T03:00:00.000Z",
      end: "2026-12-02T03:00:00.000Z",
      current_hour: "2026-12-02T01:00:00.000Z",
    });
    expect(today.hours).toHaveLength(24);
    for (const hour of today.hours) expect(hour).toMatchObject({ city, status: "pending" });
  });
});

test("consolidates an hour as Observed Weather once it ended 12 hours ago, and only once", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    await server.runWeatherCycle();
    const hour16 = "2026-11-30T16:00:00.000Z";
    const hour17 = "2026-11-30T17:00:00.000Z";

    server.clock.set("2026-12-01T04:59:59Z");
    await server.runWeatherCycle();
    expect(await hourAt(server, "2026-11-30", hour16)).toMatchObject({
      status: "forecast",
      values: forecastValues(hour16),
    });
    expect(weatherRequests(server, "archive")).toHaveLength(0);

    server.clock.set("2026-12-01T05:00:00Z");
    await server.runWeatherCycle();
    expect(await hourAt(server, "2026-11-30", hour16)).toMatchObject({
      status: "observed",
      values: observedValues(hour16),
    });
    expect(await hourAt(server, "2026-11-30", hour17)).toMatchObject({ status: "forecast" });
    const [archive] = weatherRequests(server, "archive");
    expect(Object.fromEntries(archive!.searchParams)).toEqual({
      latitude: String(joinville.latitude),
      longitude: String(joinville.longitude),
      hourly:
        "temperature_2m,apparent_temperature,weather_code,precipitation,wind_speed_10m,relative_humidity_2m",
      models: "ecmwf_ifs",
      timezone: "GMT",
      start_date: "2026-11-30",
      end_date: "2026-11-30",
    });

    server.openMeteo.respondWith(weatherProvider({ shift: 5 }));
    server.clock.set("2026-12-03T00:00:00Z");
    await server.runWeatherCycle();
    expect(await hourAt(server, "2026-11-30", hour16)).toMatchObject({
      status: "observed",
      values: observedValues(hour16),
    });
    expect(await hourAt(server, "2026-11-30", "2026-11-30T23:00:00.000Z")).toMatchObject({
      status: "observed",
      values: observedValues("2026-11-30T23:00:00.000Z", 5),
    });
  });
});

test("fills a period without cycles with Observed Weather, two weeks per archive request", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    server.clock.set("2026-12-20T12:00:00Z");
    await server.runWeatherCycle();

    expect(
      weatherRequests(server, "archive").map((url) => [
        url.searchParams.get("start_date"),
        url.searchParams.get("end_date"),
      ]),
    ).toEqual([
      ["2026-11-30", "2026-12-13"],
      ["2026-12-14", "2026-12-20"],
    ]);
    const forecasts = weatherRequests(server, "forecast");
    expect(forecasts).toHaveLength(1);
    expect(forecasts[0]!.searchParams.get("start_hour")).toBe("2026-12-20T00:00");
    expect(forecasts[0]!.searchParams.get("end_hour")).toBe("2026-12-21T03:00");

    for (const hour of (await day(server, "2026-12-01")).hours) {
      expect(hour).toMatchObject({ status: "observed", values: observedValues(hour.start) });
    }
    const latest = await day(server, "2026-12-19");
    expect(latest.hours.at(-4)).toMatchObject({ status: "observed" });
    expect(latest.hours.at(-3)).toMatchObject({ status: "forecast" });
  });
});

test("keeps the data when the provider fails and retries in the next cycle", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    const hour16 = "2026-11-30T16:00:00.000Z";

    server.openMeteo.respondWith(weatherProvider({ failing: ["forecast"] }));
    await server.runWeatherCycle();
    expect(await hourAt(server, "2026-11-30", hour16)).toMatchObject({
      status: "pending",
      values: null,
    });

    server.openMeteo.respondWith(weatherProvider());
    await server.runWeatherCycle();
    const forecast = (await day(server, "2026-11-30")).hours;
    await server.runWeatherCycle();
    expect((await day(server, "2026-11-30")).hours).toEqual(forecast);

    server.clock.set("2026-12-01T06:00:00Z");
    server.openMeteo.respondWith(weatherProvider({ failing: ["forecast", "archive"] }));
    await server.runWeatherCycle();
    const withCity = (hours: typeof forecast) => hours.filter(({ city }) => city);
    expect(withCity((await day(server, "2026-11-30")).hours)).toEqual(withCity(forecast));

    server.openMeteo.respondWith(weatherProvider());
    await server.runWeatherCycle();
    expect(await hourAt(server, "2026-11-30", hour16)).toMatchObject({ status: "observed" });
  });
});

test("ignores a late forecast for hours whose city changed while it was fetched", async () => {
  await withServer(async (server) => {
    const first = await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    server.clock.set("2026-11-30T16:20:00Z");
    const { data } = await server.api.GET("/weather/cities", { params: { query: { q: "x" } } });
    const second = data!.find(({ name }) => name === newYork.name)!;

    const provider = weatherProvider();
    let fetched!: () => void;
    const fetching = new Promise<void>((resolve) => (fetched = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    server.openMeteo.respondWith(async (url) => {
      fetched();
      await released;
      return provider(url);
    });

    const cycle = server.runWeatherCycle();
    await fetching;
    server.openMeteo.respondWith(provider);
    await server.api.POST("/weather/city-change", { body: { city_id: second.id } });
    const later = (hours: { start: string }[]) =>
      hours.filter(({ start }) => start >= "2026-11-30T17:00:00.000Z");
    for (const hour of later((await day(server, "2026-11-30")).hours)) {
      expect(hour).toMatchObject({ city: second, status: "pending", values: null });
    }
    await server.runWeatherCycle();
    release();
    await cycle;

    const hours = (await day(server, "2026-11-30")).hours;
    expect(await hourAt(server, "2026-11-30", "2026-11-30T16:00:00.000Z")).toMatchObject({
      city: first,
      status: "forecast",
    });
    for (const hour of later(hours)) {
      expect(hour).toMatchObject({ city: second, status: "forecast" });
    }
  });
});

test("gives daylight saving days their real 23 or 25 hours", async () => {
  await withServer(async (server) => {
    const city = await moveTo(server, newYork, "2026-01-10T10:20:00Z");
    server.clock.set("2026-11-30T12:00:00Z");

    const fallBack = await day(server, "2026-11-01");
    expect(fallBack).toMatchObject({
      time_zone: "America/New_York",
      start: "2026-11-01T04:00:00.000Z",
      end: "2026-11-02T05:00:00.000Z",
      current_hour: null,
    });
    expect(fallBack.hours).toHaveLength(25);
    expectContiguousHours(fallBack.hours, fallBack.start, fallBack.end);
    for (const hour of fallBack.hours) expect(hour.city).toEqual(city);

    const springForward = await day(server, "2026-03-08");
    expect(springForward).toMatchObject({
      start: "2026-03-08T05:00:00.000Z",
      end: "2026-03-09T04:00:00.000Z",
    });
    expect(springForward.hours).toHaveLength(23);
    expectContiguousHours(springForward.hours, springForward.start, springForward.end);
  });
});

test("gives every UTC hour to exactly one day in a time zone with a fractional offset", async () => {
  await withServer(async (server) => {
    await moveTo(server, kolkata, "2026-11-01T10:20:00Z");
    server.clock.set("2026-11-30T12:00:00Z");

    const first = await day(server, "2026-11-30");
    const second = await day(server, "2026-12-01");
    expect(first).toMatchObject({
      time_zone: "Asia/Kolkata",
      start: "2026-11-29T19:00:00.000Z",
      end: "2026-11-30T19:00:00.000Z",
      current_hour: "2026-11-30T12:00:00.000Z",
    });
    expect(first.hours).toHaveLength(24);
    expectContiguousHours(first.hours, first.start, first.end);
    expect(second.start).toBe(first.end);
    expect(second.hours).toHaveLength(24);
  });
});

test("starts a day crossing time zones at the midnight of the city that covers it", async () => {
  await withServer(async (server) => {
    const before = await moveTo(server, joinville, "2026-11-29T10:20:00Z");
    const after = await moveTo(server, kolkata, "2026-11-30T09:20:00Z");
    server.clock.set("2026-12-02T00:00:00Z");

    const crossing = await day(server, "2026-11-30");
    expect(crossing).toMatchObject({
      time_zone: "America/Sao_Paulo",
      start: "2026-11-30T03:00:00.000Z",
      end: "2026-11-30T19:00:00.000Z",
    });
    expect(crossing.hours).toHaveLength(16);
    expect(await day(server, "2026-12-01")).toMatchObject({
      time_zone: "Asia/Kolkata",
      start: "2026-11-30T19:00:00.000Z",
    });
    expect(crossing.hours[6]).toMatchObject({ start: iso(Date.parse(crossing.start) + 6 * HOUR) });
    expect(crossing.hours[6]!.city).toEqual(before);
    expect(crossing.hours[7]!.city).toEqual(after);
  });
});

test("makes the day before a move west longer, ending where the next day starts", async () => {
  await withServer(async (server) => {
    const home = await moveTo(server, joinville, "2026-11-27T10:20:00Z");
    const trip = await moveTo(server, newYork, "2026-11-29T09:20:00Z");
    server.clock.set("2026-12-02T12:00:00Z");

    const longer = await day(server, "2026-11-29");
    expect(longer).toMatchObject({
      time_zone: "America/Sao_Paulo",
      start: "2026-11-29T03:00:00.000Z",
      end: "2026-11-30T05:00:00.000Z",
    });
    expect(longer.hours).toHaveLength(26);
    expectContiguousHours(longer.hours, longer.start, longer.end);
    expect(longer.hours[6]!.city).toEqual(home);
    expect(longer.hours[7]!.city).toEqual(trip);

    expect(await day(server, "2026-11-30")).toMatchObject({
      time_zone: "America/New_York",
      start: "2026-11-30T05:00:00.000Z",
    });
  });
});

test("makes the day before a move east shorter, ending where the next day starts", async () => {
  await withServer(async (server) => {
    await moveTo(server, newYork, "2026-11-27T10:20:00Z");
    await moveTo(server, joinville, "2026-11-29T09:20:00Z");
    server.clock.set("2026-12-02T12:00:00Z");

    const shorter = await day(server, "2026-11-29");
    expect(shorter).toMatchObject({
      time_zone: "America/New_York",
      start: "2026-11-29T05:00:00.000Z",
      end: "2026-11-30T03:00:00.000Z",
    });
    expect(shorter.hours).toHaveLength(22);
    expectContiguousHours(shorter.hours, shorter.start, shorter.end);

    expect(await day(server, "2026-11-30")).toMatchObject({
      time_zone: "America/Sao_Paulo",
      start: "2026-11-30T03:00:00.000Z",
    });
  });
});

test("starts the day at the move when a move east skips its local midnight", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-27T10:20:00Z");
    await moveTo(server, kolkata, "2026-11-30T01:20:00Z");
    server.clock.set("2026-12-02T12:00:00Z");

    expect(await day(server, "2026-11-29")).toMatchObject({
      time_zone: "America/Sao_Paulo",
      end: "2026-11-30T02:00:00.000Z",
    });
    expect(await day(server, "2026-11-30")).toMatchObject({
      time_zone: "Asia/Kolkata",
      start: "2026-11-30T02:00:00.000Z",
      end: "2026-11-30T19:00:00.000Z",
    });
  });
});

test("gives every hour to exactly one day across moves between time zones", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-20T10:20:00Z");
    await moveTo(server, newYork, "2026-11-22T09:20:00Z");
    await moveTo(server, kolkata, "2026-11-23T20:20:00Z");
    await moveTo(server, joinville, "2026-11-25T01:20:00Z");
    await moveTo(server, newYork, "2026-11-26T02:20:00Z");
    server.clock.set("2026-11-30T12:00:00Z");

    const days = [];
    for (let date = Date.parse("2026-11-20"); date <= Date.parse("2026-11-29"); date += 24 * HOUR) {
      days.push(await day(server, iso(date).slice(0, 10)));
    }
    for (const [index, current] of days.entries()) {
      expectContiguousHours(current.hours, current.start, current.end);
      if (index > 0) expect(current.start).toBe(days[index - 1]!.end);
    }
  });
});

test("uses the time zone of the current city for days before the first Stay", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-30T15:40:00Z");
    server.clock.set("2026-11-30T18:00:00Z");

    const before = await day(server, "2026-11-20");
    expect(before).toMatchObject({
      time_zone: "America/Sao_Paulo",
      start: "2026-11-20T03:00:00.000Z",
      end: "2026-11-21T03:00:00.000Z",
    });
    for (const hour of before.hours) expect(hour).toMatchObject({ city: null, status: null });
  });
});

async function cityNamed(server: TestServer, place: Place) {
  const { data } = await server.api.GET("/weather/cities", {
    params: { query: { q: place.name } },
  });
  return data!.find(({ name }) => name === place.name)!;
}

function correct(server: TestServer, city_id: string, start: string, end: string) {
  return server.api.POST("/weather/city-corrections", { body: { city_id, start, end } });
}

/** Finds the hour in the day of its UTC date or one of its neighbours. */
async function hourStarting(server: TestServer, start: string) {
  const date = Date.parse(start);
  for (const offset of [0, -24 * HOUR, 24 * HOUR]) {
    const found = (await day(server, iso(date + offset).slice(0, 10))).hours.find(
      (hour) => hour.start === start,
    );
    if (found) return found;
  }
  throw new Error(`No day has the hour ${start}.`);
}

function requestsFor(server: TestServer, source: Source, place: Place) {
  return weatherRequests(server, source).filter(
    (url) => url.searchParams.get("latitude") === String(place.latitude),
  );
}

test("refetches corrected hours under the new city: archive when consolidable, forecast otherwise", async () => {
  await withServer(async (server) => {
    const home = await moveTo(server, joinville, "2026-11-20T09:40:00Z");
    server.clock.set("2026-11-30T15:40:00Z");
    await server.runWeatherCycle();
    const trip = await cityNamed(server, newYork);
    const consolidable = "2026-11-30T02:00:00.000Z";
    const recent = "2026-11-30T05:00:00.000Z";
    const untouched = "2026-11-30T12:00:00.000Z";
    expect(await hourStarting(server, consolidable)).toMatchObject({ status: "observed" });
    expect(await hourStarting(server, recent)).toMatchObject({ status: "forecast" });

    await correct(server, trip.id, "2026-11-29T10:00:00Z", "2026-11-30T12:00:00Z");
    for (const hour of [
      consolidable,
      recent,
      "2026-11-29T10:00:00.000Z",
      "2026-11-30T11:00:00.000Z",
    ]) {
      expect(await hourStarting(server, hour)).toMatchObject({
        city: trip,
        status: "pending",
        values: null,
      });
    }
    expect(await hourStarting(server, "2026-11-29T09:00:00.000Z")).toMatchObject({
      city: home,
      status: "observed",
    });
    expect(await hourStarting(server, untouched)).toMatchObject({
      city: home,
      status: "forecast",
    });

    server.openMeteo.requests.length = 0;
    await server.runWeatherCycle();
    expect(await hourStarting(server, consolidable)).toMatchObject({
      city: trip,
      status: "observed",
      values: observedValues(consolidable),
    });
    expect(await hourStarting(server, recent)).toMatchObject({
      city: trip,
      status: "forecast",
      values: forecastValues(recent),
    });
    expect(
      requestsFor(server, "archive", newYork).map((url) => [
        url.searchParams.get("start_date"),
        url.searchParams.get("end_date"),
      ]),
    ).toEqual([["2026-11-29", "2026-11-30"]]);
    const [forecast] = requestsFor(server, "forecast", newYork);
    expect(forecast!.searchParams.get("start_hour")).toBe("2026-11-30T03:00");
    expect(forecast!.searchParams.get("end_hour")).toBe("2026-11-30T12:00");
    expect(requestsFor(server, "archive", joinville)).toEqual([]);
  });
});

test("never brings back the old city when a fetch started before a correction ends after it", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-11-20T09:40:00Z");
    server.clock.set("2026-11-30T15:40:00Z");
    const trip = await cityNamed(server, newYork);

    const provider = weatherProvider();
    let fetched!: () => void;
    const fetching = new Promise<void>((resolve) => (fetched = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    server.openMeteo.respondWith(async (url) => {
      if (url.hostname.startsWith("archive")) {
        fetched();
        await released;
      }
      return provider(url);
    });

    const cycle = server.runWeatherCycle();
    await fetching;
    await correct(server, trip.id, "2026-11-25T00:00:00Z", "2026-11-26T00:00:00Z");
    release();
    await cycle;

    const corrected = "2026-11-25T12:00:00.000Z";
    expect(await hourStarting(server, corrected)).toMatchObject({
      city: trip,
      status: "pending",
      values: null,
    });
    expect(await hourStarting(server, "2026-11-26T12:00:00.000Z")).toMatchObject({
      status: "observed",
    });

    server.openMeteo.respondWith(provider);
    await server.runWeatherCycle();
    expect(await hourStarting(server, corrected)).toMatchObject({
      city: trip,
      status: "observed",
      values: observedValues(corrected),
    });
  });
});

test("groups the archive requests of a month-long correction by city and two-week range", async () => {
  await withServer(async (server) => {
    await moveTo(server, joinville, "2026-09-20T09:40:00Z");
    server.clock.set("2026-11-30T15:40:00Z");
    await server.runWeatherCycle();
    const trip = await cityNamed(server, newYork);

    await correct(server, trip.id, "2026-10-01T00:00:00Z", "2026-11-01T00:00:00Z");
    server.openMeteo.requests.length = 0;
    await server.runWeatherCycle();

    expect(
      requestsFor(server, "archive", newYork).map((url) => [
        url.searchParams.get("start_date"),
        url.searchParams.get("end_date"),
      ]),
    ).toEqual([
      ["2026-10-01", "2026-10-14"],
      ["2026-10-15", "2026-10-28"],
      ["2026-10-29", "2026-11-01"],
    ]);
    expect(requestsFor(server, "archive", joinville)).toEqual([]);
    for (const hour of (await day(server, "2026-10-15")).hours) {
      expect(hour).toMatchObject({ city: trip, status: "observed" });
    }
  });
});
