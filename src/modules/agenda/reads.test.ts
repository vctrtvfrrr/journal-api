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
