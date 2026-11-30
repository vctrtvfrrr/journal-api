import { expect, test } from "bun:test";
import { connectGoogle } from "../../../test/agenda";
import { type TestServer, withPooledServer, withServer } from "../../../test/api";
import { TEST_GOOGLE_CONFIG } from "../../../test/google";
import type { Schema } from "../../http/json";

const options = { googleConfig: TEST_GOOGLE_CONFIG };

async function connectCalendar(server: TestServer) {
  server.google.addCalendar({ id: "primary", accessRole: "owner", primary: true, selected: true });
  await connectGoogle(server);
  await server.waitForCalendarSync();
  return (await server.api.GET("/calendars")).data!.find(({ primary }) => primary)!.id;
}

function timedEvent(calendarId: string): Schema<"CalendarEventInput"> {
  return {
    calendar_id: calendarId,
    idempotency_key: Bun.randomUUIDv7(),
    title: "Dentist",
    description: "Bring records",
    location: "Office",
    period: {
      all_day: false,
      start: "2026-12-02T09:00:00-03:00",
      end: "2026-12-02T09:30:00-03:00",
      time_zone: "America/Sao_Paulo",
    },
  };
}

test("creates a timed Event and exposes its detail at the Location", async () => {
  await withServer(async (server) => {
    const { api } = server;
    const calendarId = await connectCalendar(server);
    const { data, response } = await api.POST("/calendar/events", { body: timedEvent(calendarId) });
    expect(response.status).toBe(201);
    expect(response.headers.get("location")).toBe(`/calendar/events/${data!.event_id}`);
    expect(data).toMatchObject({
      calendar_id: calendarId,
      title: "Dentist",
      description: "Bring records",
      location: "Office",
      series: null,
      occurrence_start: null,
      period: {
        all_day: false,
        start: "2026-12-02T12:00:00.000Z",
        end: "2026-12-02T12:30:00.000Z",
        time_zone: "America/Sao_Paulo",
      },
    });
    expect(
      (await api.GET("/calendar/events/{id}", { params: { path: { id: data!.event_id } } })).data,
    ).toEqual(data);
  }, options);
});

const day = { from: "2026-12-02", to: "2026-12-03", time_zone: "America/Sao_Paulo" };
const listEvents = async ({ api }: TestServer) =>
  (await api.GET("/calendar/occurrences", { params: { query: day } })).data!.occurrences;

const googleEventsPath = "/calendar/v3/calendars/primary/events";
const isInsert = (request: Request) =>
  request.method === "POST" && new URL(request.url).pathname === googleEventsPath;
const googleResourceId = (id: string) => id.replaceAll("-", "");

test("recovers a lost insert response after restarting the API", async () => {
  await withPooledServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const body = timedEvent(calendarId);
    const { google } = server;
    google.loseNextInsertResponse();
    google.failNext(
      (request) => new URL(request.url).pathname.endsWith("/users/me/calendarList"),
      new Response(null, { status: 503 }),
    );

    const unavailable = await server.api.POST("/calendar/events", { body });
    expect(unavailable.response.status).toBe(503);
    expect(unavailable.error?.detail).toContain("may have been applied");
    await server.restart();

    expect(await listEvents(server)).toEqual([]);
    const recovered = await server.api.POST("/calendar/events", { body });
    expect(recovered.response.status).toBe(200);
    const eventId = recovered.data!.event_id;
    expect((await listEvents(server)).map(({ event_id }) => event_id)).toEqual([eventId]);
    const [insert] = google.requests.filter(isInsert);
    expect(google.requests.filter(isInsert)).toHaveLength(1);
    expect(await insert!.json()).toMatchObject({ id: googleResourceId(eventId) });
    expect(
      google.requests.some(
        (request) =>
          request.method === "GET" &&
          new URL(request.url).pathname === `${googleEventsPath}/${googleResourceId(eventId)}`,
      ),
    ).toBe(true);
  }, options);
});

test("preserves the reserved Event ID when sync sees the insert before a retry", async () => {
  await withServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const body = timedEvent(calendarId);
    const { api, google } = server;
    google.loseNextInsertResponse();
    expect((await api.POST("/calendar/events", { body })).response.status).toBe(503);
    await server.waitForCalendarSync();

    const [imported] = await listEvents(server);
    expect(imported?.title).toBe(body.title);
    const recovered = await api.POST("/calendar/events", { body });
    expect(recovered.response.status).toBe(200);
    expect(recovered.data?.event_id).toBe(imported!.event_id);
    expect(google.requests.filter(isInsert)).toHaveLength(1);
  }, options);
});

test("rejects the key when a remotely created Event was imported and then deleted", async () => {
  await withServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const body = timedEvent(calendarId);
    const { api, google } = server;
    google.loseNextInsertResponse();
    expect((await api.POST("/calendar/events", { body })).response.status).toBe(503);
    await server.waitForCalendarSync();

    const [imported] = await listEvents(server);
    google.removeEvent("primary", googleResourceId(imported!.event_id));
    await server.runCalendarSync();

    expect((await api.POST("/calendar/events", { body })).response.status).toBe(409);
    expect(await listEvents(server)).toEqual([]);
    expect(google.requests.filter(isInsert)).toHaveLength(1);
  }, options);
});

test("replays an all-day Event with the same key and body in a different field order", async () => {
  await withServer(async (server) => {
    const { api, google } = server;
    const calendar_id = await connectCalendar(server);
    const idempotency_key = Bun.randomUUIDv7();
    const title = "Holiday";
    const period = { all_day: true, start: "2026-12-02", end: "2026-12-04" } as const;
    const created = await api.POST("/calendar/events", {
      body: { calendar_id, idempotency_key, title, period, description: null },
    });
    expect(created.response.status).toBe(201);
    expect(created.data).toMatchObject({
      title,
      period,
      description: null,
      can_edit: true,
      can_delete: true,
    });

    const replay = await api.POST("/calendar/events", {
      body: {
        description: null,
        period: { end: period.end, start: period.start, all_day: true },
        title,
        idempotency_key,
        calendar_id,
      },
    });
    expect(replay.response.status).toBe(200);
    expect(replay.data).toEqual(created.data);

    const conflict = await api.POST("/calendar/events", {
      body: { calendar_id, idempotency_key, title: "Different Event", period, description: null },
    });
    expect(conflict.response.status).toBe(409);
    expect(conflict.error?.detail).toBe("The idempotency key was used for another request.");
    expect(google.requests.filter(isInsert)).toHaveLength(1);
  }, options);
});

test("rejects creation in a read-only or hidden Calendar and rejects a missing connection", async () => {
  await withServer(async (server) => {
    const { api, google } = server;
    const disconnected = await api.POST("/calendar/events", {
      body: timedEvent(Bun.randomUUIDv7()),
    });
    expect(disconnected.response.status).toBe(409);
    expect(disconnected.error?.detail).toBe("The Google Connection is not connected.");

    google.addCalendar({
      id: "reader",
      summary: "Read only",
      accessRole: "reader",
      selected: true,
    });
    const primary = await connectCalendar(server);
    const reader = (await api.GET("/calendars")).data!.find(({ name }) => name === "Read only")!;
    google.updateCalendar("primary", { hidden: true });
    await server.runCalendarSync();

    for (const id of [reader.id, primary]) {
      const result = await api.POST("/calendar/events", { body: timedEvent(id) });
      expect(result.response.status).toBe(409);
      expect(result.error?.detail).toBe("The Calendar does not allow new Events.");
    }
    expect(
      google.requests.some(
        (request) => request.method === "POST" && new URL(request.url).pathname.endsWith("/events"),
      ),
    ).toBe(false);
  }, options);
});

test("rejects invalid or non-increasing Event periods before calling Google", async () => {
  await withServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const { api, google } = server;
    const body = timedEvent(calendarId);
    if (body.period.all_day) throw new Error("Expected a timed Event fixture.");

    for (const period of [
      { ...body.period, end: "2026-12-02T11:59:00Z" },
      { ...body.period, end: "2026-12-02T12:00:00Z" },
      { ...body.period, time_zone: "America/Invalid" },
      { all_day: true, start: "2026-12-02", end: "2026-12-02" },
      { all_day: true, start: "2026-11-31", end: "2026-12-02" },
    ] satisfies Schema<"CalendarPeriod">[]) {
      const result = await api.POST("/calendar/events", { body: { ...body, period } });
      expect(result.response.status).toBe(400);
    }
    expect(google.requests.filter(isInsert)).toHaveLength(0);
  }, options);
});

test("leaves the local copy empty on a failed insert and reuses the reserved ID", async () => {
  await withServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const body = timedEvent(calendarId);
    const { api, google } = server;
    google.failNext(isInsert, new Response(null, { status: 503 }));
    expect((await api.POST("/calendar/events", { body })).response.status).toBe(503);
    await server.waitForCalendarSync();
    expect(await listEvents(server)).toEqual([]);

    const created = await api.POST("/calendar/events", { body });
    expect(created.response.status).toBe(201);
    const ids = await Promise.all(
      google.requests
        .filter(isInsert)
        .map(async (request) => ((await request.json()) as { id: string }).id),
    );
    expect(ids).toEqual(Array(2).fill(googleResourceId(created.data!.event_id)));
  }, options);
});

test("retries a duplicate Google resource by reading the reserved ID", async () => {
  await withServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const body = timedEvent(calendarId);
    const { api, google } = server;

    google.loseNextInsertResponse();
    google.failNext(
      (request) => new URL(request.url).pathname.endsWith("/users/me/calendarList"),
      new Response(null, { status: 503 }),
    );
    expect((await api.POST("/calendar/events", { body })).response.status).toBe(503);
    await server.waitForCalendarSync();

    const isEventRead = (request: Request) =>
      request.method === "GET" && new URL(request.url).pathname.startsWith(`${googleEventsPath}/`);
    google.failNext(isEventRead, new Response(null, { status: 404 }));
    const result = await api.POST("/calendar/events", { body });
    expect(result.response.status).toBe(200);
    expect(google.requests.filter(isInsert)).toHaveLength(2);
    expect(google.requests.filter(isEventRead)).toHaveLength(2);
    expect(await listEvents(server)).toMatchObject([{ event_id: result.data!.event_id }]);
  }, options);
});

test("serializes creation with a sync of the same Calendar", async () => {
  await withPooledServer(async (server) => {
    const calendarId = await connectCalendar(server);
    const { api, google } = server;

    const listStarted = Promise.withResolvers<void>();
    const listResponse = Promise.withResolvers<Response>();
    const duringSync = Promise.withResolvers<boolean>();
    google.failNext((request) => {
      if (request.method !== "GET" || new URL(request.url).pathname !== googleEventsPath) {
        return false;
      }
      listStarted.resolve();
      return true;
    }, listResponse.promise);
    google.failNext(
      (request) => {
        if (isInsert(request)) duringSync.resolve(true);
        return false;
      },
      new Response(null, { status: 500 }),
    );

    const sync = server.runCalendarSync();
    await listStarted.promise;
    const creation = api.POST("/calendar/events", { body: timedEvent(calendarId) });
    try {
      expect(await Promise.race([duringSync.promise, Bun.sleep(100).then(() => false)])).toBe(
        false,
      );
    } finally {
      listResponse.resolve(Response.json({ items: [], nextSyncToken: "0" }));
      await sync;
      await creation;
    }
    expect((await creation).response.status).toBe(201);
    expect(google.requests.filter(isInsert)).toHaveLength(1);
  }, options);
});
