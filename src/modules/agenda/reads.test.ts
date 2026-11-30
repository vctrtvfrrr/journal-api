import { expect, test } from "bun:test";
import { connectGoogle } from "../../../test/agenda";
import { withServer } from "../../../test/api";
import { TEST_GOOGLE_CONFIG } from "../../../test/google";

const day = { from: "2026-11-30", to: "2026-12-01", time_zone: "America/New_York" };

test("validates civil ranges and returns an empty list without a connection", async () => {
  await withServer(async ({ api }) => {
    expect((await api.GET("/calendars")).data).toEqual([]);
    async function read(query: typeof day) {
      return api.GET("/calendar/occurrences", { params: { query } });
    }
    expect((await read(day)).data).toEqual({ occurrences: [], incomplete: false });
    expect((await read({ ...day, to: "2027-01-31" })).response.status).toBe(200);
    for (const query of [
      { ...day, to: day.from },
      { ...day, to: "2027-02-01" },
      { ...day, to: "2026-11-31" },
      { ...day, time_zone: "America/Unknown" },
      { ...day, time_zone: "+02:00" },
    ]) {
      expect((await read(query)).response.status).toBe(400);
    }
  });
});

test("lists only visible Calendars with their colors and write access", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({
        id: "primary",
        accessRole: "owner",
        selected: true,
        primary: true,
        summary: "Personal",
        backgroundColor: "#ABCDEF",
      });
      google.addCalendar({
        id: "team",
        accessRole: "reader",
        selected: true,
        summary: "Team",
        backgroundColor: "#08604f",
      });
      google.addCalendar({ id: "hidden", accessRole: "writer", selected: true, hidden: true });
      google.addCalendar({ id: "unselected", accessRole: "owner", selected: false });
      google.addCalendar({ id: "availability", accessRole: "freeBusyReader", selected: true });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const { data } = await api.GET("/calendars");
      expect(data?.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
        {
          id: expect.any(String),
          name: "Personal",
          color: "#abcdef",
          primary: true,
          writable: true,
        },
        {
          id: expect.any(String),
          name: "Team",
          color: "#08604f",
          primary: false,
          writable: false,
        },
      ]);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("lists civil and timed Events by their first visible day, excluding declined invitations", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "primary", accessRole: "owner", selected: true });
      const allDay = { start: { date: "2026-11-29" }, end: { date: "2026-12-01" } };
      const timed = {
        start: { dateTime: "2026-11-30T00:00:00-05:00", timeZone: "America/New_York" },
        end: { dateTime: "2026-12-01T00:00:00-05:00", timeZone: "America/New_York" },
      };
      google.putEvent("primary", { ...timed, id: "midnight", summary: "Ends at midnight" });
      google.putEvent("primary", { ...allDay, id: "all-day-2", summary: "All day 2" });
      google.putEvent("primary", { ...allDay, id: "all-day-1", summary: "All day 1" });
      google.putEvent("primary", {
        ...allDay,
        id: "declined",
        summary: "Declined",
        attendees: [{ self: true, responseStatus: "declined" }],
      });
      google.putEvent("primary", { ...timed, id: "timed", summary: "Also timed" });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const read = async (query: typeof day) =>
        (await api.GET("/calendar/occurrences", { params: { query } })).data?.occurrences;
      const occurrences = (await read(day))!;
      expect(occurrences.map(({ period }) => period.all_day)).toEqual([true, true, false, false]);
      for (const kind of [true, false]) {
        const tied = occurrences
          .filter(({ period }) => period.all_day === kind)
          .map(({ event_id }) => event_id);
        expect(tied).toEqual(tied.toSorted());
      }
      expect(await read({ ...day, from: "2026-12-01", to: "2026-12-02" })).toEqual([]);
      expect(await read({ ...day, time_zone: "Pacific/Kiritimati" })).toHaveLength(4);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("details expose the Event period and eligibility and become unavailable when hidden", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "writer", accessRole: "writer", selected: true });
      google.addCalendar({ id: "organizer@example.com", accessRole: "owner", hidden: true });
      const event = {
        start: { dateTime: "2026-11-30T09:00:00-05:00", timeZone: "America/New_York" },
        end: { dateTime: "2026-11-30T10:00:00-05:00" },
        organizer: { email: "owner@example.com" },
        eventType: "default",
        description: "Notes",
        location: "Office",
        htmlLink: "https://calendar.google.com/calendar/event",
      };
      for (const [title, fields] of Object.entries({
        Owner: {},
        "Owned Calendar": { organizer: { email: "organizer@example.com" } },
        Guests: { attendees: [{ responseStatus: "accepted" }] },
        Special: { eventType: "focusTime" },
        Invitation: { organizer: { self: true, email: "another@example.com" } },
      })) {
        google.putEvent("writer", { ...event, ...fields, id: title, summary: title });
      }
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const { data } = await api.GET("/calendar/occurrences", { params: { query: day } });
      expect(data?.occurrences).toHaveLength(5);
      const detail = (id: string, occurrence_start?: string) =>
        api.GET("/calendar/events/{id}", { params: { path: { id }, query: { occurrence_start } } });
      for (const { title, event_id } of data!.occurrences) {
        const editable = title === "Owner" || title === "Owned Calendar";
        expect((await detail(event_id.toUpperCase())).data).toMatchObject({
          title,
          description: "Notes",
          location: "Office",
          html_link: "https://calendar.google.com/calendar/event",
          version: expect.any(String),
          can_edit: editable,
          can_delete: editable,
          series: null,
          occurrence_start: null,
          period: {
            all_day: false,
            start: "2026-11-30T14:00:00.000Z",
            end: "2026-11-30T15:00:00.000Z",
            time_zone: "America/New_York",
          },
        });
      }
      const eventId = data!.occurrences[0]!.event_id;
      expect((await detail(eventId, day.from)).response.status).toBe(400);
      expect((await detail("bad-id")).response.status).toBe(400);
      expect((await detail(Bun.randomUUIDv7())).response.status).toBe(404);

      google.updateCalendar("writer", { hidden: true });
      await server.runCalendarSync();
      expect((await detail(eventId)).response.status).toBe(404);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("moved Occurrences use their effective periods and retain their original starts", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "primary", accessRole: "owner", selected: true });
      const timed = {
        start: { dateTime: "2026-11-23T09:00:00-05:00", timeZone: "America/New_York" },
        end: { dateTime: "2026-11-23T10:00:00-05:00" },
      };
      google.putEvent("primary", {
        ...timed,
        id: "series",
        summary: "Series",
        recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
      });
      google.putEvent("primary", {
        id: "moved-in",
        recurringEventId: "series",
        originalStartTime: timed.start,
        summary: "Moved in",
        start: { date: "2026-11-30" },
        end: { date: "2026-12-01" },
      });
      google.putEvent("primary", {
        id: "moved-out",
        recurringEventId: "series",
        originalStartTime: { dateTime: "2026-11-30T14:00:00Z" },
        summary: "Moved out",
        start: { date: "2026-12-03" },
        end: { date: "2026-12-04" },
      });
      google.putEvent("primary", {
        id: "cancelled",
        recurringEventId: "series",
        originalStartTime: { dateTime: "2026-12-07T09:00:00-05:00" },
        status: "cancelled",
      });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const list = async (query: typeof day) =>
        (await api.GET("/calendar/occurrences", { params: { query } })).data!;
      const visible = await list({ ...day, time_zone: "Pacific/Kiritimati" });
      expect(visible.incomplete).toBe(false);
      expect(visible.occurrences).toEqual([
        {
          event_id: expect.any(String),
          calendar_id: expect.any(String),
          occurrence_start: "2026-11-23T14:00:00Z",
          title: "Moved in",
          location: null,
          period: { all_day: true, start: "2026-11-30", end: "2026-12-01" },
        },
      ]);
      const eventId = visible.occurrences[0]!.event_id;
      expect((await list({ ...day, from: "2026-11-23" })).occurrences).toEqual(visible.occurrences);
      expect((await list({ ...day, to: "2026-12-14" })).occurrences).toMatchObject([
        { event_id: eventId, title: "Moved in" },
        { event_id: eventId, title: "Moved out", occurrence_start: "2026-11-30T14:00:00Z" },
      ]);
      expect(
        (await list({ ...day, from: "2026-12-14", to: "2026-12-15" })).occurrences,
      ).toMatchObject([
        {
          event_id: eventId,
          title: "Series",
          occurrence_start: "2026-12-14T14:00:00Z",
          period: {
            all_day: false,
            start: "2026-12-14T14:00:00.000Z",
            end: "2026-12-14T15:00:00.000Z",
            time_zone: "America/New_York",
          },
        },
      ]);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("a broken series marks the list incomplete and preserves readable Events and exceptions", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "primary", accessRole: "owner", selected: true });
      const period = { start: { date: "2026-11-30" }, end: { date: "2026-12-01" } };
      google.putEvent("primary", {
        ...period,
        id: "broken",
        summary: "Broken",
        recurrence: ["RRULE:FREQ=BOGUS"],
      });
      google.putEvent("primary", {
        ...period,
        id: "exception",
        recurringEventId: "broken",
        originalStartTime: { date: "2026-11-27" },
        summary: "Known exception",
      });
      google.putEvent("primary", {
        id: "missing-period",
        summary: "Series without a readable period",
        recurrence: ["RRULE:FREQ=DAILY"],
      });
      google.putEvent("primary", {
        ...period,
        id: "exception-with-no-master-period",
        recurringEventId: "missing-period",
        originalStartTime: { date: "2026-11-28" },
        summary: "Exception with no master period",
      });
      google.putEvent("primary", { ...period, id: "one", summary: "One-time" });
      google.putEvent("primary", {
        ...period,
        id: "valid",
        summary: "Valid",
        recurrence: ["RRULE:FREQ=DAILY;COUNT=2"],
      });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const { data } = await api.GET("/calendar/occurrences", { params: { query: day } });
      expect(data?.incomplete).toBe(true);
      expect(data?.occurrences.map(({ title }) => title).toSorted()).toEqual([
        "Exception with no master period",
        "Known exception",
        "One-time",
        "Valid",
      ]);
      for (const exception of data!.occurrences.filter(({ title }) => /exception/i.test(title))) {
        const detail = await api.GET("/calendar/events/{id}", {
          params: {
            path: { id: exception.event_id },
            query: { occurrence_start: exception.occurrence_start! },
          },
        });
        expect(detail.data).toMatchObject(exception);
      }
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("recurring detail keeps Occurrence and series fields, permissions, and versions separate", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "primary", accessRole: "owner", selected: true });
      const owned = { eventType: "default", organizer: { email: "owner@example.com" } };
      google.putEvent("primary", {
        ...owned,
        id: "master",
        summary: "Master title",
        description: "Master description",
        location: "Master location",
        start: { dateTime: "2026-11-30T14:00:00Z", timeZone: "America/New_York" },
        end: { dateTime: "2026-11-30T15:00:00Z" },
        recurrence: ["RRULE:FREQ=DAILY;COUNT=4"],
      });
      google.putEvent("primary", {
        ...owned,
        id: "moved",
        recurringEventId: "master",
        originalStartTime: { dateTime: "2026-12-01T14:00:00Z" },
        summary: "Moved title",
        description: "Moved description",
        location: "Moved location",
        htmlLink: "https://calendar.google.com/calendar/event?eid=moved",
        start: { date: "2026-12-16" },
        end: { date: "2026-12-18" },
      });
      google.putEvent("primary", {
        ...owned,
        id: "with-guests",
        recurringEventId: "master",
        originalStartTime: { dateTime: "2026-12-02T14:00:00Z" },
        summary: "With guests",
        start: { date: "2026-12-17" },
        end: { date: "2026-12-18" },
        attendees: [{ responseStatus: "accepted" }],
      });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const list = await api.GET("/calendar/occurrences", { params: { query: day } });
      const [generated] = list.data!.occurrences;
      expect(generated?.occurrence_start).toBe("2026-11-30T14:00:00Z");
      const id = generated!.event_id;
      const detail = (occurrence_start?: string) =>
        api.GET("/calendar/events/{id}", {
          params: { path: { id }, query: { occurrence_start } },
        });
      for (const invalid of [undefined, "", "2026-11-30", "2026-11-30T09:00:00-05:00"]) {
        expect((await detail(invalid)).response.status).toBe(400);
      }
      expect((await detail("2026-12-04T14:00:00Z")).response.status).toBe(404);
      expect((await detail("2026-11-30T14:00:00.123Z")).response.status).toBe(404);
      expect((await detail("2026-12-03T14:00:00Z")).data).toMatchObject({
        event_id: id,
        occurrence_start: "2026-12-03T14:00:00Z",
        title: "Master title",
      });

      const ordinary = (await detail("2026-11-30T14:00:00.000Z")).data!;
      expect(ordinary).toMatchObject({
        ...generated!,
        can_edit: true,
        can_delete: true,
        version: expect.any(String),
      });
      expect(ordinary.series).toEqual({
        title: "Master title",
        description: "Master description",
        location: "Master location",
        can_edit: false,
        can_delete: false,
        version: expect.any(String),
      });
      const moved = (await detail("2026-12-01T14:00:00Z")).data!;
      expect(moved).toMatchObject({
        event_id: id,
        occurrence_start: "2026-12-01T14:00:00Z",
        title: "Moved title",
        description: "Moved description",
        location: "Moved location",
        html_link: "https://calendar.google.com/calendar/event?eid=moved",
        period: { all_day: true, start: "2026-12-16", end: "2026-12-18" },
        can_edit: true,
        can_delete: true,
        series: ordinary.series,
      });
      expect(new Set([ordinary.version, moved.version, ordinary.series!.version]).size).toBe(3);
      expect((await detail("2026-12-02T14:00:00Z")).data?.can_edit).toBe(false);

      google.removeEvent("primary", "with-guests");
      await server.runCalendarSync();
      expect((await detail("2026-12-02T14:00:00Z")).response.status).toBe(404);
      expect((await detail("2026-12-01T14:00:00Z")).data?.series).toEqual({
        ...ordinary.series!,
        can_edit: true,
        can_delete: true,
      });
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});

test("all-day detail requires a civil original start even when an Occurrence becomes timed", async () => {
  await withServer(
    async (server) => {
      const { api, google } = server;
      google.addCalendar({ id: "primary", accessRole: "owner", selected: true });
      google.putEvent("primary", {
        id: "master",
        summary: "Civil series",
        start: { date: "2026-11-29" },
        end: { date: "2026-11-30" },
        recurrence: ["RRULE:FREQ=DAILY;COUNT=3", "EXDATE;VALUE=DATE:20261201"],
      });
      google.putEvent("primary", {
        id: "timed-exception",
        recurringEventId: "master",
        originalStartTime: { date: "2026-11-30" },
        summary: "Now timed",
        start: { dateTime: "2026-11-30T14:00:00Z", timeZone: "America/New_York" },
        end: { dateTime: "2026-11-30T15:00:00Z" },
      });
      await connectGoogle(server);
      await server.waitForCalendarSync();

      const { data } = await api.GET("/calendar/occurrences", { params: { query: day } });
      const [exception] = data!.occurrences;
      expect(exception?.title).toBe("Now timed");
      const detail = (occurrence_start: string) =>
        api.GET("/calendar/events/{id}", {
          params: { path: { id: exception!.event_id }, query: { occurrence_start } },
        });
      expect((await detail("2026-11-30T14:00:00Z")).response.status).toBe(400);
      expect((await detail("2026-12-01")).response.status).toBe(404);
      expect((await detail("2026-11-30")).data).toMatchObject(exception!);
    },
    { googleConfig: TEST_GOOGLE_CONFIG },
  );
});
