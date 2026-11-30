import { expect, test } from "bun:test";
import { connectGoogle } from "../../../test/agenda";
import { withPooledServer, withServer } from "../../../test/api";
import { TEST_GOOGLE_CONFIG } from "../../../test/google";

test("calendar sync requires a connection and accepts a new run after 30 seconds", async () => {
  await withServer(
    async (server) => {
      const { api, clock } = server;
      expect((await api.POST("/calendar/sync")).response.status).toBe(409);

      await connectGoogle(server);
      await server.waitForCalendarSync();
      const initial = (await api.GET("/calendar/connection")).data!;
      expect(initial).toMatchObject({
        status: "connected",
        has_local_snapshot: true,
        last_synced_at: expect.any(String),
        last_sync_error: null,
        sync_in_progress: false,
      });
      clock.advance(29_999);
      expect((await api.POST("/calendar/sync")).response.status).toBe(200);
      clock.advance(1);
      expect((await api.POST("/calendar/sync")).response.status).toBe(202);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("a running sync can be joined and cannot publish after a disconnect", async () => {
  await withPooledServer(
    async (server) => {
      const { api, google } = server;
      const entered = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      google.failNext((request) => {
        if (!request.url.includes("/calendarList")) return false;
        entered.resolve();
        return true;
      }, response.promise);

      try {
        await connectGoogle(server);
        await entered.promise;
        const joined = await api.POST("/calendar/sync");
        expect(joined.response.status).toBe(202);
        expect(joined.data).toMatchObject({
          sync_in_progress: true,
          has_local_snapshot: false,
        });
        expect((await api.DELETE("/calendar/connection")).response.status).toBe(204);
        response.resolve(
          Response.json({
            items: [{ id: "late", selected: true, accessRole: "owner" }],
          }),
        );
        await server.waitForCalendarSync();

        expect((await api.GET("/calendar/connection")).data).toMatchObject({
          status: "not_connected",
          has_local_snapshot: false,
          last_synced_at: null,
        });
        expect((await api.GET("/calendars")).data).toEqual([]);
        expect(google.requests.filter(({ url }) => url.includes("/calendars/"))).toHaveLength(0);
      } finally {
        response.resolve(Response.json({ items: [] }));
      }
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("hidden and unselected Calendars keep their UUIDs and CalendarList access loss removes them", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "visible", summary: "Main", accessRole: "owner", selected: true });
      google.addCalendar({ id: "hidden", accessRole: "owner", selected: true, hidden: true });
      google.addCalendar({ id: "free-busy", accessRole: "freeBusyReader", selected: true });
      google.addCalendar({ id: "unselected", accessRole: "reader" });
      await connectGoogle(server);
      await server.waitForCalendarSync();
      const [original] = (await api.GET("/calendars")).data!;
      expect(original?.name).toBe("Main");
      expect((await api.GET("/calendars")).data).toHaveLength(1);
      expect(
        google.requests
          .filter(({ url }) => url.includes("/calendarList"))
          .map(({ url }) => new URL(url).searchParams.get("showHidden")),
      ).toEqual(["true", "true"]);

      google.updateCalendar("visible", { hidden: true });
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data).toEqual([]);
      google.updateCalendar("visible", { hidden: false, selected: false });
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data).toEqual([]);
      google.updateCalendar("visible", { selected: true });
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data).toEqual([original!]);

      google.removeCalendar("visible");
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data).toEqual([]);
      google.addCalendar({ id: "visible", selected: true, accessRole: "owner" });
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data?.[0]?.id).not.toBe(original?.id);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("a hidden Calendar copy does not count as the first visible import", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "old", accessRole: "owner", selected: true });
      await connectGoogle(server);
      await server.waitForCalendarSync();
      expect((await api.GET("/calendar/connection")).data?.has_local_snapshot).toBe(true);

      google.updateCalendar("old", { hidden: true });
      google.addCalendar({ id: "new", accessRole: "owner", selected: true });
      google.failNext(({ url }) => new URL(url).pathname.endsWith("/new/events"), "network");
      await server.runCalendarSync();
      expect((await api.GET("/calendars")).data).toEqual([]);
      expect((await api.GET("/calendar/connection")).data?.has_local_snapshot).toBe(false);

      await server.runCalendarSync();
      expect((await api.GET("/calendar/connection")).data?.has_local_snapshot).toBe(true);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("a failed cycle and a revoked grant both preserve the most recent readable copy", async () => {
  await withServer(
    async (server) => {
      const { api, clock, google } = server;
      google.addCalendar({ id: "calendar", accessRole: "owner", selected: true });
      await connectGoogle(server);
      await server.waitForCalendarSync();
      const calendars = (await api.GET("/calendars")).data;
      expect(calendars).toHaveLength(1);
      const previous = (await api.GET("/calendar/connection")).data;
      expect(previous?.last_synced_at).toBe(clock.now().toISOString());

      google.failNext(({ url }) => url.includes("/calendarList"), "network");
      clock.advance(30_000);
      await server.runCalendarSync();
      expect((await api.GET("/calendar/connection")).data).toMatchObject({
        status: "connected",
        last_synced_at: previous?.last_synced_at,
        last_sync_error: expect.any(String),
        has_local_snapshot: true,
      });

      google.revokeGrant();
      clock.advance(3600_000);
      await server.runCalendarSync();
      expect((await api.GET("/calendar/connection")).data).toMatchObject({
        status: "revoked",
        sync_in_progress: false,
        has_local_snapshot: true,
        last_synced_at: previous?.last_synced_at,
      });
      expect((await api.GET("/calendars")).data).toEqual([{ ...calendars![0]!, writable: false }]);
      expect((await api.POST("/calendar/sync")).response.status).toBe(409);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("cross-origin browser cookies cannot request a sync", async () => {
  await withServer(async ({ loginWithCookie, cookieClientFor }) => {
    const { token } = await loginWithCookie();
    const browser = cookieClientFor(token, {
      origin: "https://other.test",
      "sec-fetch-site": "cross-site",
    });
    expect((await browser.POST("/calendar/sync")).response.status).toBe(403);
  });
});

test("a Calendar with reduced access is hidden until its fresh import finishes", async () => {
  await withPooledServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "main", accessRole: "writer", selected: true });
      const item = google.putEvent("main", {
        id: "private",
        summary: "Private appointment",
        visibility: "private",
        start: { date: "2026-11-30" },
        end: { date: "2026-12-01" },
      });
      await connectGoogle(server);
      await server.waitForCalendarSync();
      const [calendar] = (await api.GET("/calendars")).data!;
      const path = "/calendar/occurrences";
      const params = { query: { from: "2026-11-30", to: "2026-12-01", time_zone: "UTC" } };
      const [event] = (await api.GET(path, { params })).data!.occurrences;
      expect(event?.title).toBe("Private appointment");

      const entered = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      google.updateCalendar("main", { accessRole: "reader" });
      google.failNext(({ url }) => {
        if (!new URL(url).pathname.endsWith("/events")) return false;
        entered.resolve();
        return true;
      }, response.promise);
      const cycle = server.runCalendarSync();

      try {
        await entered.promise;
        expect((await api.GET("/calendars")).data).toEqual([]);
        expect((await api.GET(path, { params })).data?.occurrences).toEqual([]);
        expect((await api.GET("/calendar/connection")).data?.has_local_snapshot).toBe(false);
      } finally {
        response.resolve(Response.json({ items: [item], nextSyncToken: "1" }));
        await cycle;
      }

      expect((await api.GET("/calendars")).data).toEqual([{ ...calendar!, writable: false }]);
      expect((await api.GET(path, { params })).data?.occurrences).toEqual([
        { ...event!, title: "Busy" },
      ]);
      const lastRequest = new URL(google.requests.at(-1)!.url);
      expect(lastRequest.searchParams.get("syncToken")).toBeNull();
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});
