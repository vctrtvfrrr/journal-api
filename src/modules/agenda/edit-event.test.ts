import { expect, spyOn, test } from "bun:test";
import { connectGoogle } from "../../../test/agenda";
import { type TestServer, withPooledServer, withServer } from "../../../test/api";
import { TEST_GOOGLE_CONFIG } from "../../../test/google";
import type { Schema } from "../../http/json";
import type { GoogleEvent } from "./google-calendar";

const options = { googleConfig: TEST_GOOGLE_CONFIG };
const start = "2026-12-02T12:00:00Z";
const event: GoogleEvent = {
  id: "dentist",
  summary: "Dentist",
  description: "Bring records",
  location: "Office",
  eventType: "default",
  organizer: { email: "owner@example.com" },
  start: { dateTime: start, timeZone: "UTC" },
  end: { dateTime: "2026-12-02T12:30:00Z", timeZone: "UTC" },
};
const day = { from: "2026-12-02", to: "2026-12-03", time_zone: "UTC" };
const eventPath = "/calendar/events/{id}";
const list = async ({ api }: TestServer, query = day) =>
  (await api.GET("/calendar/occurrences", { params: { query } })).data!.occurrences;
const mutations = ({ google }: TestServer) =>
  google.requests.filter(({ method }) => method === "PATCH" || method === "DELETE");

async function importEvent(server: TestServer, remote: GoogleEvent = event, query = day) {
  server.google.addCalendar({ id: "primary", accessRole: "owner", primary: true, selected: true });
  const saved = server.google.putEvent("primary", remote);
  await connectGoogle(server);
  await server.waitForCalendarSync();
  const [occurrence] = await list(server, query);
  const params = { path: { id: occurrence!.event_id } };
  const { data } = await server.api.GET(eventPath, {
    params: { ...params, query: { occurrence_start: occurrence!.occurrence_start ?? undefined } },
  });
  return { saved, params, detail: data! };
}

type EditQuery = { version: string; scope?: "occurrence" | "series"; occurrence_start?: string };

function patch(
  { api }: TestServer,
  detail: Schema<"CalendarEvent">,
  body: Schema<"CalendarEventChanges">,
  query: EditQuery = { version: detail.version },
) {
  return api.PATCH(eventPath, { params: { path: { id: detail.event_id }, query }, body });
}

test("patching a one-time Event changes only the sent fields", async () => {
  await withServer(async (server) => {
    const { saved, params, detail } = await importEvent(server);
    const result = await patch(server, detail, { title: "Follow-up", location: null });
    expect(result.response.status).toBe(200);
    expect(result.data).toMatchObject({
      event_id: detail.event_id,
      title: "Follow-up",
      description: "Bring records",
      location: null,
      period: detail.period,
    });
    expect(result.data!.version).not.toBe(detail.version);
    const [request] = mutations(server);
    expect(request!.headers.get("if-match")).toBe(saved.etag!);
    expect(await request!.json()).toEqual({ summary: "Follow-up", location: null });
    expect((await server.api.GET(eventPath, { params })).data).toEqual(result.data);
  }, options);
});

const master: GoogleEvent = { ...event, id: "series", recurrence: ["RRULE:FREQ=DAILY;COUNT=3"] };
const instance: GoogleEvent = {
  ...event,
  id: "series_first",
  recurringEventId: master.id,
  originalStartTime: event.start,
  etag: '"first-instance"',
};

const occurrenceQuery = (detail: Schema<"CalendarEvent">): EditQuery => ({
  scope: "occurrence",
  occurrence_start: detail.occurrence_start!,
  version: detail.version,
});

const seriesQuery = (detail: Schema<"CalendarEvent">): EditQuery => ({
  scope: "series",
  version: detail.series!.version,
});

function remove(
  { api }: TestServer,
  detail: Schema<"CalendarEvent">,
  query: EditQuery = { version: detail.version },
) {
  return api.DELETE(eventPath, { params: { path: { id: detail.event_id }, query } });
}

test("editing an Occurrence can switch it to all-day and retain its original timed identity", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(server, master);
    server.google.setInstances("primary", master.id, [instance]);
    const period = { all_day: true, start: "2026-12-02", end: "2026-12-03" } as const;
    const result = await patch(server, detail, { period }, occurrenceQuery(detail));
    expect(result.response.status).toBe(200);
    expect(result.data).toMatchObject({
      event_id: detail.event_id,
      occurrence_start: start,
      period,
    });
    expect(mutations(server)[0]!.headers.get("if-match")).toBe(instance.etag!);
    const reread = await server.api.GET(eventPath, {
      params: { ...params, query: { occurrence_start: start } },
    });
    expect(reread.data).toEqual(result.data);
    expect(await list(server)).toMatchObject([{ occurrence_start: start, period }]);

    const timed = {
      all_day: false,
      start: "2026-12-02T15:00:00.000Z",
      end: "2026-12-02T16:00:00.000Z",
      time_zone: "UTC",
    } as const;
    const edited = await patch(
      server,
      result.data!,
      { title: "Moved to later", period: timed },
      occurrenceQuery(result.data!),
    );
    expect(edited.response.status).toBe(200);
    expect(edited.data).toMatchObject({
      occurrence_start: start,
      title: "Moved to later",
      period: timed,
    });
  }, options);
});

test("deleting one Occurrence suppresses it while later Occurrences remain visible", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    server.google.setInstances("primary", master.id, [instance]);
    expect((await remove(server, detail, occurrenceQuery(detail))).response.status).toBe(204);
    expect(mutations(server)[0]!.headers.get("if-match")).toBe(instance.etag!);
    await server.runCalendarSync();
    expect(await list(server)).toEqual([]);
    const result = await server.api.GET("/calendar/occurrences", {
      params: { query: { ...day, to: "2026-12-05" } },
    });
    expect(result.data!.occurrences.map(({ occurrence_start }) => occurrence_start)).toEqual([
      "2026-12-03T12:00:00Z",
      "2026-12-04T12:00:00Z",
    ]);
  }, options);
});

test("a visible owned Event does not need a title to be editable", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, { ...event, summary: undefined });
    expect(detail).toMatchObject({
      title: "",
      description: event.description,
      can_edit: true,
      can_delete: true,
    });
  }, options);
});

test("a revoked snapshot keeps Occurrence and series details and disables writing", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(server, master);
    expect(detail).toMatchObject({ can_edit: true, can_delete: true });
    expect(detail.series).toMatchObject({ can_edit: true, can_delete: true });

    server.google.revokeGrant();
    server.clock.advance(3_600_000);
    await server.runCalendarSync();

    const result = await server.api.GET(eventPath, {
      params: { ...params, query: { occurrence_start: start } },
    });
    expect(result.response.status).toBe(200);
    expect(result.data).toEqual({
      ...detail,
      can_edit: false,
      can_delete: false,
      series: { ...detail.series!, can_edit: false, can_delete: false },
    });
  }, options);
});

test("a series edit changes the title and retains the recurrence rule", async () => {
  await withServer(async (server) => {
    const { saved, detail } = await importEvent(server, master);
    const response = await patch(server, detail, { title: "Follow-up" }, seriesQuery(detail));
    expect(response.response.status).toBe(200);
    expect(response.data!.series).toMatchObject({ title: "Follow-up", can_edit: true });
    expect(response.data!.series!.version).not.toBe(detail.series!.version);
    expect(await mutations(server)[0]!.json()).toEqual({ summary: "Follow-up" });
    expect(mutations(server)[0]!.headers.get("if-match")).toBe(saved.etag!);
    const { data } = await server.api.GET("/calendar/occurrences", {
      params: { query: { ...day, to: "2026-12-05" } },
    });
    expect(data!.occurrences.map(({ title }) => title)).toEqual(Array(3).fill("Follow-up"));
  }, options);
});

test("a series edit returns the master even when its first start is excluded", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(
      server,
      { ...master, recurrence: [...master.recurrence!, "EXDATE:20261202T120000Z"] },
      { ...day, to: "2026-12-05" },
    );
    expect(detail.occurrence_start).toBe("2026-12-03T12:00:00Z");

    const result = await patch(server, detail, { title: "Follow-up" }, seriesQuery(detail));
    expect(result.response.status).toBe(200);
    expect(result.data).toMatchObject({
      event_id: detail.event_id,
      occurrence_start: null,
      title: "Follow-up",
      period: {
        all_day: false,
        start: "2026-12-02T12:00:00.000Z",
        end: "2026-12-02T12:30:00.000Z",
        time_zone: "UTC",
      },
      version: result.data?.series?.version,
      can_edit: true,
      can_delete: true,
    });
    const excluded = await server.api.GET(eventPath, {
      params: { ...params, query: { occurrence_start: start } },
    });
    expect(excluded.response.status).toBe(404);
    const occurrence = await server.api.GET(eventPath, {
      params: { ...params, query: { occurrence_start: detail.occurrence_start! } },
    });
    expect(occurrence.data?.title).toBe("Follow-up");
    expect(occurrence.data?.version).not.toBe(result.data?.version);
  }, options);
});

const writesEvent = ({ method }: Request) => method === "PATCH" || method === "DELETE";
const listsEvents = (request: Request) =>
  request.method === "GET" && new URL(request.url).pathname.endsWith("/events");
const listsCalendars = (request: Request) =>
  request.method === "GET" && new URL(request.url).pathname.endsWith("/calendarList");

test("a stale local version returns a conflict and schedules reconciliation", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(server);
    const updated = await patch(server, detail, { title: "First edit" });
    expect(updated.response.status).toBe(200);
    const requestCount = server.google.requests.length;

    const stale = await patch(server, detail, { title: "Stale edit" });
    expect(stale.response.status).toBe(409);
    expect(stale.error?.detail).toBe("The Event changed since it was read.");
    await server.waitForCalendarSync();
    expect(server.google.requests.slice(requestCount).some(listsCalendars)).toBe(true);
    expect(mutations(server)).toHaveLength(1);
    expect((await server.api.GET(eventPath, { params })).data?.title).toBe("First edit");
  }, options);
});

test("Google's 412 returns a conflict and refreshes the Event", async () => {
  await withServer(async (server) => {
    const { saved, detail, params } = await importEvent(server);
    server.google.putEvent("primary", { ...event, summary: "Changed on Google" });

    const stale = await remove(server, detail);
    expect(stale.response.status).toBe(409);
    expect(stale.error?.detail).toBe("The Event changed since it was read.");
    expect(mutations(server)[0]!.headers.get("if-match")).toBe(saved.etag!);
    await server.waitForCalendarSync();
    expect((await server.api.GET(eventPath, { params })).data?.title).toBe("Changed on Google");
  }, options);
});

test("a change to an ordinary Occurrence's projection on Google returns a conflict", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    server.google.putEvent("primary", { ...instance, summary: "Changed on Google" });
    server.google.setInstances("primary", master.id, [
      { ...instance, summary: "Changed on Google" },
    ]);

    const result = await patch(server, detail, { title: "My edit" }, occurrenceQuery(detail));
    expect(result.response.status).toBe(409);
    expect(result.error?.detail).toBe("The Event changed since it was read.");
    expect(mutations(server)).toEqual([]);
    await server.waitForCalendarSync();
    expect((await list(server))[0]?.title).toBe("Changed on Google");
  }, options);
});

test.each(["PATCH", "DELETE"] as const)(
  "%s rejects a new Google exception with the same displayed details",
  async (method) => {
    await withServer(async (server) => {
      const { detail, params } = await importEvent(server, master);
      const changed = { ...instance, transparency: "transparent" };
      const exception = server.google.putEvent("primary", changed);
      server.google.setInstances("primary", master.id, [exception]);

      const result =
        method === "PATCH"
          ? await patch(server, detail, { title: "My edit" }, occurrenceQuery(detail))
          : await remove(server, detail, occurrenceQuery(detail));
      expect(result.response.status).toBe(409);
      expect(result.error?.detail).toBe("The Event changed since it was read.");
      expect(mutations(server)).toEqual([]);
      const current = await server.api.GET(eventPath, {
        params: { ...params, query: { occurrence_start: start } },
      });
      expect(current.data!.version).not.toBe(detail.version);
      expect(current.data).toEqual({ ...detail, version: current.data!.version });
    }, options);
  },
);

test("a new exception created before the provider instance read blocks a generated edit", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    const response = Promise.withResolvers<Response>();
    server.google.failNext(({ url }) => {
      if (!new URL(url).pathname.endsWith("/instances")) return false;
      const changed = { ...instance, transparency: "transparent" };
      const exception = server.google.putEvent("primary", changed);
      response.resolve(Response.json({ items: [exception] }));
      return true;
    }, response.promise);

    const result = await patch(server, detail, { title: "My edit" }, occurrenceQuery(detail));
    expect(result.response.status).toBe(409);
    expect(mutations(server)).toEqual([]);
  }, options);
});

test("a master change during the provider instance read blocks a generated edit", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    const response = Promise.withResolvers<Response>();
    server.google.failNext(({ url }) => {
      if (!new URL(url).pathname.endsWith("/instances")) return false;
      server.google.putEvent("primary", { ...master, summary: "Changed series" });
      response.resolve(Response.json({ items: [instance] }));
      return true;
    }, response.promise);

    const result = await patch(server, detail, { title: "My edit" }, occurrenceQuery(detail));
    expect(result.response.status).toBe(409);
    expect(mutations(server)).toEqual([]);
    expect((await list(server))[0]?.title).toBe("Changed series");
  }, options);
});

test("an ordinary Occurrence that gained attendees on Google is read-only", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    server.google.setInstances("primary", master.id, [{ ...instance, attendees: [{}] }]);
    const result = await patch(server, detail, { title: "My edit" }, occurrenceQuery(detail));
    expect(result.response.status).toBe(409);
    expect(result.error?.detail).toBe("The Event cannot be edited from the Journal.");
    expect(mutations(server)).toEqual([]);
  }, options);
});

test("a series write syncs the Calendar first and rejects a newly read-only exception", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    server.google.putEvent("primary", { ...instance, attendees: [{}] });

    const result = await patch(server, detail, { title: "My edit" }, seriesQuery(detail));
    expect(result.response.status).toBe(409);
    expect(result.error?.detail).toBe("The Event cannot be edited from the Journal.");
    expect(mutations(server)).toEqual([]);
  }, options);
});

test("a series period change returns 400", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server, master);
    const result = await patch(server, detail, { period: detail.period }, seriesQuery(detail));
    expect(result.response.status).toBe(400);
    expect(mutations(server)).toEqual([]);
  }, options);
});

test("a one-time Event rejects a scope and an empty patch", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server);
    expect(
      (await remove(server, detail, { scope: "series", version: detail.version })).response.status,
    ).toBe(400);
    expect((await patch(server, detail, {})).response.status).toBe(400);
    expect(mutations(server)).toEqual([]);
  }, options);
});

test("a vanished instance returns 404 and preserves its series", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(server, master);
    server.google.setInstances("primary", master.id, [instance]);
    server.google.failNext(writesEvent, new Response(null, { status: 404 }));
    const result = await remove(server, detail, occurrenceQuery(detail));
    expect(result.response.status).toBe(404);
    await server.waitForCalendarSync();

    const next = await server.api.GET(eventPath, {
      params: { ...params, query: { occurrence_start: "2026-12-03T12:00:00Z" } },
    });
    expect(next.data).toMatchObject({ event_id: detail.event_id, title: event.summary });
  }, options);
});

test("deleting a series hides all its Occurrences despite an older Google list", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(server, master);
    const saved = server.google.putEvent("primary", { ...instance, summary: "Exception" });
    expect((await remove(server, detail, seriesQuery(detail))).response.status).toBe(204);

    server.google.failNext(
      listsEvents,
      Response.json({
        items: [master, saved],
        nextSyncToken: "3",
      }),
    );
    await server.runCalendarSync();
    expect(await list(server)).toEqual([]);
    expect(
      (
        await server.api.GET(eventPath, {
          params: { ...params, query: { occurrence_start: start } },
        })
      ).response.status,
    ).toBe(404);
  }, options);
});

test("a one-time Event deleted in the Journal stays deleted through a stale list", async () => {
  await withServer(async (server) => {
    const { saved, detail } = await importEvent(server);
    expect((await remove(server, detail)).response.status).toBe(204);
    server.google.failNext(listsEvents, Response.json({ items: [saved], nextSyncToken: "2" }));
    await server.runCalendarSync();
    expect(await list(server)).toEqual([]);
  }, options);
});

test("an unavailable Google write returns 503 and requests a sync", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server);
    for (const mutation of [
      () => patch(server, detail, { title: "New title" }),
      () => remove(server, detail),
    ]) {
      const requestCount = server.google.requests.length;
      server.google.failNext(writesEvent, new Response(null, { status: 503 }));
      const result = await mutation();
      expect(result.response.status).toBe(503);
      expect(result.error?.detail).toContain("may have been applied");
      await server.waitForCalendarSync();
      expect(server.google.requests.slice(requestCount).some(listsCalendars)).toBe(true);
    }
    expect((await list(server))[0]?.title).toBe(event.summary);
  }, options);
});

test("a failed local publication after a confirmed patch returns 503 and reconciles", async () => {
  await withServer(async (server) => {
    const { detail, params } = await importEvent(server);
    await server.sql`ALTER TABLE calendar_events ADD CHECK (title <> 'Confirmed on Google')`;
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await patch(server, detail, { title: "Confirmed on Google" });
      expect(result.response.status).toBe(503);
      await server.waitForCalendarSync();
      expect((await server.api.GET(eventPath, { params })).data?.title).toBe(event.summary);
    } finally {
      logged.mockRestore();
    }
    await server.sql`ALTER TABLE calendar_events DROP CONSTRAINT calendar_events_title_check`;

    await server.runCalendarSync();
    expect((await server.api.GET(eventPath, { params })).data?.title).toBe("Confirmed on Google");
  }, options);
});

test("a valid request without a Google Connection returns a connection conflict", async () => {
  await withServer(async ({ api }) => {
    const result = await api.DELETE(eventPath, {
      params: { path: { id: Bun.randomUUIDv7() }, query: { version: "example-version" } },
    });
    expect(result.response.status).toBe(409);
    expect(result.error?.detail).toBe("The Google Connection is not connected.");
  }, options);
});

test("an update for an unknown Event returns 404 with a connected account", async () => {
  await withServer(async (server) => {
    const { detail } = await importEvent(server);
    const result = await patch(
      server,
      { ...detail, event_id: Bun.randomUUIDv7() },
      { title: "New title" },
    );
    expect(result.response.status).toBe(404);
    expect(mutations(server)).toEqual([]);
  }, options);
});

test("the Calendar sync completes before a concurrent edit starts its Google write", async () => {
  await withPooledServer(async (server) => {
    const { detail } = await importEvent(server);
    const listStarted = Promise.withResolvers<void>();
    const listResponse = Promise.withResolvers<Response>();
    server.google.failNext((request) => {
      if (!listsEvents(request)) return false;
      listStarted.resolve();
      return true;
    }, listResponse.promise);

    const sync = server.runCalendarSync();
    await listStarted.promise;
    const edit = patch(server, detail, { title: "After sync" });
    try {
      expect(await Promise.race([edit.then(() => true), Bun.sleep(100).then(() => false)])).toBe(
        false,
      );
      expect(mutations(server)).toEqual([]);
    } finally {
      listResponse.resolve(Response.json({ items: [], nextSyncToken: "1" }));
      await sync;
      await edit;
    }
    expect((await edit).response.status).toBe(200);
  }, options);
});
