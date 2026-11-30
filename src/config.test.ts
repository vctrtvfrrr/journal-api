import { afterEach, describe, expect, test } from "bun:test";
import { googleCalendarConfig, trustedOrigins } from "./config";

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

describe("googleCalendarConfig", () => {
  const valid = {
    GOOGLE_CLIENT_ID: "client",
    GOOGLE_CLIENT_SECRET: "secret",
    GOOGLE_REDIRECT_URI: "https://journal.test/api/calendar/connection/callback",
    GOOGLE_TOKEN_KEY: Buffer.alloc(32, 42).toString("base64"),
  };

  function configure(values: Partial<typeof valid>, run: () => void) {
    const keys = Object.keys(valid) as (keyof typeof valid)[];
    const original = keys.map((key) => Bun.env[key]);
    try {
      for (const key of keys) {
        const value = values[key];
        if (value === undefined) delete Bun.env[key];
        else Bun.env[key] = value;
      }
      run();
    } finally {
      keys.forEach((key, index) => {
        const value = original[index];
        if (value === undefined) delete Bun.env[key];
        else Bun.env[key] = value;
      });
    }
  }

  test("is disabled when all four variables are absent or empty", () => {
    configure({}, () => expect(googleCalendarConfig()).toBeUndefined());
    configure(
      {
        GOOGLE_CLIENT_ID: "",
        GOOGLE_CLIENT_SECRET: "",
        GOOGLE_REDIRECT_URI: "",
        GOOGLE_TOKEN_KEY: "",
      },
      () => expect(googleCalendarConfig()).toBeUndefined(),
    );
  });

  test("requires all four variables together", () => {
    configure({ GOOGLE_CLIENT_ID: "client" }, () => {
      expect(googleCalendarConfig).toThrow(
        "Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI and GOOGLE_TOKEN_KEY together, or none of them.",
      );
    });
  });

  test.each([Buffer.alloc(16).toString("base64"), "A".repeat(43) + "!"])(
    "rejects an invalid token key",
    (key) => {
      configure({ ...valid, GOOGLE_TOKEN_KEY: key }, () => {
        expect(googleCalendarConfig).toThrow("GOOGLE_TOKEN_KEY must be 32 bytes in base64.");
      });
    },
  );

  test.each([
    "http://journal.test/calendar/connection/callback",
    "https://journal.test/calendar/connection/callback?code=sample",
    "https://journal.test/x",
  ])("rejects an invalid callback URI", (uri) => {
    configure({ ...valid, GOOGLE_REDIRECT_URI: uri }, () => {
      expect(googleCalendarConfig).toThrow(
        "GOOGLE_REDIRECT_URI must be an https URL that ends with /calendar/connection/callback.",
      );
    });
  });

  test("returns the decoded key and accepts a localhost callback", () => {
    const redirectUri = "http://localhost:8080/calendar/connection/callback";
    configure({ ...valid, GOOGLE_REDIRECT_URI: redirectUri }, () => {
      expect(googleCalendarConfig()).toEqual({
        clientId: "client",
        clientSecret: "secret",
        redirectUri,
        tokenKey: new Uint8Array(32).fill(42),
      });
    });
  });
});
