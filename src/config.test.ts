import { afterEach, describe, expect, test } from "bun:test";
import { trustedOrigins } from "./config";

const original = Bun.env.TRUSTED_ORIGINS;

afterEach(() => {
  if (original === undefined) delete Bun.env.TRUSTED_ORIGINS;
  else Bun.env.TRUSTED_ORIGINS = original;
});

describe("trustedOrigins", () => {
  test("is empty without TRUSTED_ORIGINS", () => {
    delete Bun.env.TRUSTED_ORIGINS;

    expect(trustedOrigins()).toEqual([]);
  });

  test("reads a comma-separated list of origins", () => {
    Bun.env.TRUSTED_ORIGINS = "https://journal.example.com, http://localhost:5173,";

    expect(trustedOrigins()).toEqual(["https://journal.example.com", "http://localhost:5173"]);
  });

  test.each([
    ["a path", "https://journal.example.com/app"],
    ["a trailing slash", "https://journal.example.com/"],
    ["no scheme", "journal.example.com"],
  ])("refuses an entry with %s", (_, entry) => {
    Bun.env.TRUSTED_ORIGINS = entry;

    expect(trustedOrigins).toThrow("TRUSTED_ORIGINS");
  });
});
