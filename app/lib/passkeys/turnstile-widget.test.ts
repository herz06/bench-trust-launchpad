import { describe, expect, test } from "bun:test";
import { setBotCheckToken, takeBotCheckToken } from "./bot-check-token";
import { turnstileSiteKey } from "./turnstile-widget";

/**
 * The sign-in page's bot check (the verification round's R-H-01), without
 * a DOM: the site key read from Bench's public settings, and the token
 * handed to the X step's request once.
 */

const answering =
  (body: unknown, status = 200) =>
  async () =>
    Response.json(body, { status });

describe("Turnstile's site key", () => {
  test("is Bench's public setting, read without the cache", async () => {
    const asked: { input: string; init?: RequestInit }[] = [];
    expect(
      await turnstileSiteKey(async (input, init) => {
        asked.push({ input, init });
        return Response.json({ turnstileSiteKey: "0x4AAAAAAA_site-key" });
      })
    ).toBe("0x4AAAAAAA_site-key");
    expect(asked).toEqual([
      { input: "/api/auth/config", init: { cache: "no-store" } },
    ]);
  });

  test("none where Bench checks none, and for anything that isn't a key", async () => {
    for (const fetcher of [
      answering({ turnstileSiteKey: null }),
      answering({ turnstileSiteKey: "" }),
      answering({}),
      answering({ turnstileSiteKey: "a key with spaces" }),
      answering({ turnstileSiteKey: "x".repeat(101) }),
      answering({ turnstileSiteKey: 7 }),
      answering({ turnstileSiteKey: "0x4AAAAAAA" }, 503),
      async () => new Response("not json"),
      async () => {
        throw new Error("offline");
      },
    ])
      expect(await turnstileSiteKey(fetcher)).toBeNull();
  });
});

describe("the bot check's token", () => {
  test("is taken once: a token works once at Cloudflare anyway", () => {
    setBotCheckToken("token-1");
    expect(takeBotCheckToken()).toBe("token-1");
    expect(takeBotCheckToken()).toBeUndefined();
    setBotCheckToken(null);
    expect(takeBotCheckToken()).toBeUndefined();
  });
});
