import { describe, expect, test } from "bun:test";
import { parseDateBounds } from "./partial-date";

describe("parseDateBounds", () => {
  test("reads from and to as Partial Dates", () => {
    expect(parseDateBounds(new URLSearchParams("from=2026-12&to=2026"), "2026-11-28")).toEqual({
      from: { date: "2026-12-01 00:00:00", date_precision: "month" },
      to: { date: "2026-01-01 00:00:00", date_precision: "year" },
    });
  });

  test("accepts a range without bounds", () => {
    expect(parseDateBounds(new URLSearchParams(), "2026-11-28")).toEqual({});
  });

  test("rejects a date that is not in the calendar, naming the example", async () => {
    const response = parseDateBounds(new URLSearchParams("from=2026-02-29"), "2026-11-28");

    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(400);
    expect(await (response as Response).json()).toMatchObject({
      detail: "The from query parameter must be a Partial Date that exists, such as 2026-11-28.",
    });
  });

  test("rejects a range that starts after the end of to", async () => {
    const response = parseDateBounds(
      new URLSearchParams("from=2026-12-02&to=2026-12-01"),
      "2026-11-28",
    );

    expect((response as Response).status).toBe(400);
    expect(await (response as Response).json()).toMatchObject({
      detail: "The from query parameter must not start after the end of to.",
    });
  });

  test("accepts a range inside one period", () => {
    expect(
      parseDateBounds(new URLSearchParams("from=2026-11-28T23:59&to=2026-11-28"), "2026-11-28"),
    ).not.toBeInstanceOf(Response);
  });
});
