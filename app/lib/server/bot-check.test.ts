import "./test-env";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { BOT_CHECK_ACTION, createBotCheck, SITEVERIFY_URL } from "./bot-check";

/**
 * The X step's bot check against a stand-in for Cloudflare's siteverify:
 * nothing here reaches the network (the verification round's R-H-01).
 */

let logged: ReturnType<typeof spyOn>;
beforeAll(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
});
// Put back, so that the next file's console doesn't carry what this one logged.
afterAll(() => {
  logged.mockRestore();
});

type Seen = { url: string; init: RequestInit; form: URLSearchParams };

/** Cloudflare as a test sees it: what it was asked, and what it answers. */
function cloudflare(
  answer: (form: URLSearchParams) => Response | Promise<Response>
) {
  const seen: Seen[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    const form = new URLSearchParams(String(init.body));
    seen.push({ url, init, form });
    return answer(form);
  };
  return { fetch, seen };
}

const good = (more: Record<string, unknown> = {}) =>
  Response.json({
    success: true,
    hostname: "bench.markets",
    action: BOT_CHECK_ACTION,
    "error-codes": [],
    ...more,
  });

describe("the bot check", () => {
  test("asks Cloudflare once with Bench's secret, the token and the client's address, and takes a good answer", async () => {
    const cf = cloudflare(() => good());
    const check = createBotCheck({
      secretKey: "secret-key",
      hostname: "bench.markets",
      fetch: cf.fetch,
    });
    expect(await check("token-1", "203.0.113.7")).toBe(true);
    expect(cf.seen).toHaveLength(1);
    const [asked] = cf.seen;
    expect(asked.url).toBe(SITEVERIFY_URL);
    expect(asked.init.method).toBe("POST");
    expect(asked.init.redirect).toBe("error");
    expect(Object.fromEntries(asked.form)).toEqual({
      secret: "secret-key",
      response: "token-1",
      remoteip: "203.0.113.7",
    });
    // Without the client's address, none is sent.
    await check("token-2", null);
    expect(cf.seen[1].form.has("remoteip")).toBe(false);
  });

  test("no token, or one too long, asks nobody and passes nothing", async () => {
    const cf = cloudflare(() => good());
    const check = createBotCheck({ secretKey: "s", fetch: cf.fetch });
    expect(await check(undefined, null)).toBe(false);
    expect(await check("", null)).toBe(false);
    expect(await check("x".repeat(2049), null)).toBe(false);
    expect(cf.seen).toEqual([]);
  });

  test("whatever isn't a good answer for Bench's host and action passes nothing, and the log says why, never the token", async () => {
    logged.mockClear();
    const cases: Array<[() => Response | Promise<Response>, string]> = [
      [
        () =>
          Response.json({
            success: false,
            "error-codes": ["invalid-input-response"],
          }),
        "refused",
      ],
      [() => Response.json({ success: "true" }), "refused"],
      [() => good({ hostname: "evil.example" }), "hostname"],
      [() => good({ action: "something-else" }), "action"],
      [() => good({ action: undefined }), "action"],
      [() => new Response("<html>oops</html>", { status: 200 }), "unavailable"],
      [() => Response.json(null), "unreadable"],
      [() => new Response("busy", { status: 503 }), "unavailable"],
      [
        () => {
          throw new TypeError("fetch failed");
        },
        "unavailable",
      ],
    ];
    for (const [answer, reason] of cases) {
      const check = createBotCheck({
        secretKey: "s",
        hostname: "bench.markets",
        fetch: cloudflare(answer).fetch,
      });
      expect(await check("secret-token", "203.0.113.7")).toBe(false);
      expect(logged.mock.lastCall?.join(" ")).toBe(
        `[passkeys] bot check refused: ${reason}`
      );
    }
    for (const call of logged.mock.calls)
      expect(call.join(" ")).not.toContain("secret-token");
  });

  test("a Cloudflare that doesn't answer in time passes nothing", async () => {
    const check = createBotCheck({
      secretKey: "s",
      timeoutMs: 20,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener("abort", () =>
            reject(new DOMException("timed out", "TimeoutError"))
          )
        ),
    });
    expect(await check("token", null)).toBe(false);
  });

  test("without a hostname to hold it to, any host's widget counts (a development server)", async () => {
    const check = createBotCheck({
      secretKey: "s",
      fetch: cloudflare(() => good({ hostname: "localhost" })).fetch,
    });
    expect(await check("token", null)).toBe(true);
  });
});
