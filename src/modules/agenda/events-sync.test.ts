import { expect, test } from "bun:test";
import { connectGoogle } from "../../../test/agenda";
import { withServer } from "../../../test/api";
import { TEST_GOOGLE_CONFIG } from "../../../test/google";

test("imports every page and reads the incremental changes from the local copy", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({
        id: "primary",
        primary: true,
        selected: true,
        accessRole: "owner",
        summary: "Work",
        backgroundColor: "#1A73E8",
        timeZone: "America/Sao_Paulo",
      });
      const period = { start: { date: "2026-11-30" }, end: { date: "2026-12-01" } };
      for (const title of ["Doctor", "Lunch", "Appointment"]) {
        google.putEvent("primary", { ...period, id: title, summary: title });
      }
      await connectGoogle(server);
      await server.waitForCalendarSync();

      expect((await api.GET("/calendars")).data).toEqual([
        { id: expect.any(String), name: "Work", color: "#1a73e8", writable: true, primary: true },
      ]);
      const read = async () =>
        (
          await api.GET("/calendar/occurrences", {
            params: { query: { from: "2026-11-30", to: "2026-12-01", time_zone: "Asia/Tokyo" } },
          })
        ).data!.occurrences;
      const before = await read();
      expect(before.map((event) => event.title).sort()).toEqual(["Appointment", "Doctor", "Lunch"]);

      google.putEvent("primary", { ...period, id: "Doctor", summary: "Updated" });
      google.removeEvent("primary", "Lunch");
      await server.runCalendarSync();
      const after = await read();
      expect(after.map((event) => event.title).sort()).toEqual(["Appointment", "Updated"]);
      expect(after.find((event) => event.title === "Updated")?.event_id).toBe(
        before.find((event) => event.title === "Doctor")?.event_id,
      );
      const pages = google.requests
        .map(({ url }) => new URL(url))
        .filter(({ pathname }) => pathname.endsWith("/events"));
      expect(
        pages.map(({ searchParams }) => [
          searchParams.get("syncToken"),
          searchParams.get("pageToken"),
        ]),
      ).toEqual([
        [null, null],
        [null, "2"],
        ["3", null],
      ]);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("a failed later page keeps the cursor and the whole last successful snapshot", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "main", selected: true, accessRole: "owner" });
      const period = { start: { date: "2026-11-30" }, end: { date: "2026-12-01" } };
      google.putEvent("main", { ...period, id: "initial", summary: "Original" });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      google.putEvent("main", { ...period, id: "initial", summary: "Updated" });
      google.putEvent("main", { ...period, id: "new1", summary: "New 1" });
      google.putEvent("main", { ...period, id: "new2", summary: "New 2" });
      google.failNext(
        ({ url }) => {
          const { pathname, searchParams } = new URL(url);
          return pathname.endsWith("/events") && searchParams.get("pageToken") === "2";
        },
        new Response(null, { status: 503 }),
      );

      const read = async () =>
        (
          await api.GET("/calendar/occurrences", {
            params: { query: { from: "2026-11-30", to: "2026-12-01", time_zone: "UTC" } },
          })
        )
          .data!.occurrences.map(({ title }) => title)
          .sort();

      await server.runCalendarSync();
      expect(await read()).toEqual(["Original"]);
      expect((await api.GET("/calendar/connection")).data?.last_sync_error).toEqual(
        expect.any(String),
      );
      await server.runCalendarSync();
      expect(await read()).toEqual(["New 1", "New 2", "Updated"]);
      expect((await api.GET("/calendar/connection")).data?.last_sync_error).toBeNull();
      const cursors = google.requests
        .map(({ url }) => new URL(url))
        .filter(
          ({ pathname, searchParams }) =>
            pathname.endsWith("/events") && !searchParams.has("pageToken"),
        )
        .map(({ searchParams }) => searchParams.get("syncToken"));
      expect(cursors).toEqual([null, "1", "1"]);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("an expired sync token replaces the snapshot while keeping Event UUIDs", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "main", selected: true, accessRole: "owner" });
      const period = { start: { date: "2026-11-30" }, end: { date: "2026-12-01" } };
      const event = google.putEvent("main", { ...period, id: "stay", summary: "Remains" });
      google.putEvent("main", { ...period, id: "absent", summary: "Gone" });
      await connectGoogle(server);
      await server.waitForCalendarSync();
      const read = async () =>
        (
          await api.GET("/calendar/occurrences", {
            params: { query: { from: "2026-11-30", to: "2026-12-01", time_zone: "UTC" } },
          })
        ).data!.occurrences;
      const before = await read();

      google.expireSyncTokens("main");
      google.failNext(
        ({ url }) => {
          const { pathname, searchParams } = new URL(url);
          return pathname.endsWith("/events") && !searchParams.has("syncToken");
        },
        Response.json({ items: [event], nextSyncToken: "3" }),
      );
      await server.runCalendarSync();
      expect(await read()).toEqual([before.find(({ title }) => title === "Remains")!]);
      const missing = before.find(({ title }) => title === "Gone")!.event_id;
      expect(
        (await api.GET("/calendar/events/{id}", { params: { path: { id: missing } } })).response
          .status,
      ).toBe(404);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("a stale sync item is checked against the current Event before publication", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "main", selected: true, accessRole: "owner" });
      const period = { start: { date: "2026-11-30" }, end: { date: "2026-12-01" } };
      const stale = google.putEvent("main", { ...period, id: "event", summary: "Stale" });
      google.putEvent("main", { ...period, id: "event", summary: "Current" });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      google.failNext(
        ({ url }) => new URL(url).pathname.endsWith("/events"),
        Response.json({ items: [stale], nextSyncToken: "2" }),
      );
      await server.runCalendarSync();

      const { data } = await api.GET("/calendar/occurrences", {
        params: { query: { from: "2026-11-30", to: "2026-12-01", time_zone: "UTC" } },
      });
      expect(data?.occurrences.map(({ title }) => title)).toEqual(["Current"]);
      expect(
        google.requests.some(({ url }) => new URL(url).pathname.endsWith("/events/event")),
      ).toBe(true);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("Calendar access lost during event synchronization immediately removes its local copy", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "main", selected: true, accessRole: "owner" });
      await connectGoogle(server);
      await server.waitForCalendarSync();
      expect((await api.GET("/calendars")).data).toHaveLength(1);

      google.failNext(
        ({ url }) => new URL(url).pathname.endsWith("/events"),
        new Response(null, { status: 403 }),
      );
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data).toEqual([]);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});
