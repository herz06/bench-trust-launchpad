import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  COINGECKO_SOL_PRICE_URL,
  createSolUsdSource,
  SOL_USD_REFRESH_MS,
  SOL_USD_STALE_MS,
  SOL_USD_TIMEOUT_MS,
} from "./sol-usd";

/** Stands for CoinGecko's API key: it must never show up anywhere but the request's header. */
const KEY = "coingecko-secret-test-key";

type Call = { url: string; init: RequestInit };

/** CoinGecko, as far as the source asks it: every call is noted and answered by `answer`. */
function coingecko(
  answer: (call: Call) => Response | Promise<Response> = () => good()
) {
  const calls: Call[] = [];
  const state = { answer };
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return state.answer(call);
  }) as typeof fetch;
  return { impl, calls, state };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * CoinGecko's answer for SOL's price, as `/simple/price` gives it with the
 * time it was set (seen 2026-12-02: `{"solana":{"usd":72.58,
 * "last_updated_at":1796242767}}`).
 */
const good = (usd = 163.42, lastUpdatedAt = 1_762_810_830) =>
  json({ solana: { usd, last_updated_at: lastUpdatedAt } });

/** A clock that only moves when a test moves it. */
function clock() {
  const state = { time: 1_762_810_840_000 };
  return { state, now: () => state.time };
}

/** What the source wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The source wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is a code, and none carries the key.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[market\] sol-usd: (timeout|unreachable|http_[0-9]{3}|bad_answer|old_price)$/
    );
    expect(line).not.toContain(KEY);
  }
});

describe("the request to CoinGecko", () => {
  test("SOL's price in dollars, with the key in its header and ten seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const b = coingecko();
      const source = createSolUsdSource({
        apiKey: KEY,
        fetchImpl: b.impl,
        now: clock().now,
      });
      expect(await source.rate()).toEqual({
        usd: 163.42,
        asOf: 1_762_810_830,
        stale: false,
      });
      expect(b.calls).toHaveLength(1);
      const [{ url, init }] = b.calls;
      // SOL's price in dollars, every decimal of it, and when it was set.
      expect(url).toBe(
        "https://pro-api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_last_updated_at=true&precision=full"
      );
      expect(url).toBe(COINGECKO_SOL_PRICE_URL);
      expect(init.headers).toEqual({
        "x-cg-pro-api-key": KEY,
        accept: "application/json",
      });
      // A GET, never cached, and never followed anywhere else with the key.
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(init.cache).toBe("no-store");
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(SOL_USD_TIMEOUT_MS).toBe(10_000);
      expect(timeout.mock.calls).toEqual([[10_000]]);
      // The key is in the header and nowhere in the address.
      expect(url).not.toContain(KEY);
    } finally {
      timeout.mockRestore();
    }
  });

  test("nothing is fetched unless the rate is asked for", async () => {
    const b = coingecko();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    c.state.time += 3_600_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.calls).toHaveLength(0);
    // An hour on, CoinGecko's price is of that hour.
    b.state.answer = () => good(163.42, Math.floor(c.state.time / 1000) - 10);
    await source.rate();
    expect(b.calls).toHaveLength(1);
  });

  test("without a key there is no rate, and nobody is asked", async () => {
    const b = coingecko();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: "",
      fetchImpl: b.impl,
      now: c.now,
    });
    for (let i = 0; i < 5; i++) {
      expect(await source.rate()).toBeNull();
      c.state.time += 60_000;
    }
    expect(b.calls).toHaveLength(0);
    expect(errors).toEqual([]);
  });
});

describe("how often CoinGecko is asked", () => {
  test("once a minute at the most, however many ask", async () => {
    expect(SOL_USD_REFRESH_MS).toBe(60_000);
    const b = coingecko();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    const first = await source.rate();
    b.state.answer = () => good(170.5, 1_762_810_845);
    c.state.time += 59_999;
    for (let i = 0; i < 100; i++) expect(await source.rate()).toEqual(first);
    expect(b.calls).toHaveLength(1);

    c.state.time += 1;
    expect(await source.rate()).toEqual({
      usd: 170.5,
      asOf: 1_762_810_845,
      stale: false,
    });
    expect(b.calls).toHaveLength(2);
  });

  test("those who ask at the same time share one request", async () => {
    let answer!: (response: Response) => void;
    const b = coingecko(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: clock().now,
    });
    const asked = [source.rate(), source.rate(), source.rate()];
    expect(b.calls).toHaveLength(1);
    answer(good());
    expect(await Promise.all(asked)).toEqual(
      Array(3).fill({ usd: 163.42, asOf: 1_762_810_830, stale: false })
    );
    expect(b.calls).toHaveLength(1);
  });

  test("a failed request counts: CoinGecko isn't asked again before the minute is over", async () => {
    const b = coingecko(() => json({ status: { error_code: 500 } }, 500));
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    for (let i = 0; i < 10; i++) expect(await source.rate()).toBeNull();
    c.state.time += 59_999;
    expect(await source.rate()).toBeNull();
    expect(b.calls).toHaveLength(1);
    c.state.time += 1;
    expect(await source.rate()).toBeNull();
    expect(b.calls).toHaveLength(2);
    expect(errors).toEqual([
      "[market] sol-usd: http_500",
      "[market] sol-usd: http_500",
    ]);
  });

  test("the times can be set", async () => {
    const c = clock();
    // A price of the clock's own second: 3 seconds of staleness leave no room for an older one.
    const b = coingecko(() => good(163.42, Math.floor(c.state.time / 1000)));
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
      refreshMs: 1_000,
      staleMs: 3_000,
    });
    await source.rate();
    c.state.time += 999;
    await source.rate();
    expect(b.calls).toHaveLength(1);
    c.state.time += 1;
    b.state.answer = () => json({}, 503);
    expect((await source.rate())?.stale).toBe(true);
    expect(b.calls).toHaveLength(2);
    c.state.time += 1_999;
    expect((await source.rate())?.stale).toBe(true);
    c.state.time += 1;
    expect(await source.rate()).toBeNull();
  });
});

describe("an answer that isn't a rate", () => {
  /** What a source that never had a rate makes of one answer: null, and one line. */
  async function refused(answer: () => Response | Promise<Response>) {
    errors.length = 0;
    const b = coingecko(answer);
    const source = createSolUsdSource({ apiKey: KEY, fetchImpl: b.impl });
    expect(await source.rate()).toBeNull();
    expect(b.calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    return errors[0];
  }

  test("anything but SOL's price from $0.01 to $1,000,000 and its time is a bad answer", async () => {
    const sol = { usd: 163.42, last_updated_at: 1_762_810_830 };
    const bad: unknown[] = [
      {},
      { solana: null },
      { solana: {} },
      { solana: [163.42, 1_762_810_830] },
      // Another coin's price, or SOL's in another currency.
      { bitcoin: sol },
      { solana: { eur: sol.usd, last_updated_at: sol.last_updated_at } },
      { solana: { ...sol, usd: 0 } },
      { solana: { ...sol, usd: -163.42 } },
      // Outside the rates taken as SOL's (step 10): a cent to a million dollars.
      { solana: { ...sol, usd: 0.0099 } },
      { solana: { ...sol, usd: 4e-7 } },
      { solana: { ...sol, usd: 1_000_000.01 } },
      { solana: { ...sol, usd: 1e303 } },
      { solana: { ...sol, usd: "163.42" } },
      { solana: { ...sol, usd: null } },
      { solana: { last_updated_at: sol.last_updated_at } },
      { solana: { usd: sol.usd } },
      { solana: { ...sol, last_updated_at: 0 } },
      { solana: { ...sol, last_updated_at: -5 } },
      { solana: { ...sol, last_updated_at: 1_762_810_830.5 } },
      { solana: { ...sol, last_updated_at: "1762810830" } },
      { solana: { ...sol, last_updated_at: null } },
      { solana: { ...sol, last_updated_at: 2 ** 60 } },
      // CoinGecko's ways of saying no, under a status of success.
      { status: { error_code: 429, error_message: "Rate limit exceeded" } },
      { error: "coin not found" },
      null,
      [],
      "163.42",
      163.42,
    ];
    for (const body of bad)
      expect(await refused(() => json(body))).toBe(
        "[market] sol-usd: bad_answer"
      );
    // A price too large to be a number, and what isn't JSON at all.
    for (const text of [
      '{"solana":{"usd":1e999,"last_updated_at":1762810830}}',
      "<html>Bad gateway</html>",
      "",
    ])
      expect(await refused(() => new Response(text, { status: 200 }))).toBe(
        "[market] sol-usd: bad_answer"
      );
  });

  test("a price at either bound is a rate: a cent and a million dollars a SOL (step 10)", async () => {
    for (const value of [0.01, 1_000_000]) {
      const b = coingecko(() => good(value));
      const source = createSolUsdSource({
        apiKey: KEY,
        fetchImpl: b.impl,
        now: clock().now,
      });
      expect(await source.rate()).toEqual({
        usd: value,
        asOf: 1_762_810_830,
        stale: false,
      });
    }
    expect(errors).toEqual([]);
  });

  test("a status that isn't a success, whatever comes with it", async () => {
    // Even a good rate in the body doesn't count then.
    for (const status of [400, 401, 403, 404, 429, 500, 503])
      expect(await refused(() => withStatus(good(), status))).toBe(
        `[market] sol-usd: http_${status}`
      );
  });

  test("no answer in ten seconds: timeout; no connection: unreachable", async () => {
    expect(
      await refused(() => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      })
    ).toBe("[market] sol-usd: timeout");
    // The answer began, and its body didn't finish in time.
    expect(
      await refused(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.reject(
              new DOMException("The operation timed out.", "TimeoutError")
            ),
        } as unknown as Response)
      )
    ).toBe("[market] sol-usd: timeout");
    for (const failure of [
      new TypeError("fetch failed"),
      new Error("connect ECONNREFUSED"),
      // A redirect, which the request refuses to follow.
      new TypeError("redirect mode is set to error"),
      "not even an error",
    ])
      expect(
        await refused(() => {
          throw failure;
        })
      ).toBe("[market] sol-usd: unreachable");
  });
});

/** `response`'s body under another status. */
async function withStatus(response: Response, status: number) {
  return new Response(await response.text(), { status });
}

describe("when CoinGecko stops giving a rate", () => {
  test("the last good rate is served, marked stale, for ten minutes; after that there is none", async () => {
    expect(SOL_USD_STALE_MS).toBe(600_000);
    const b = coingecko();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    const started = c.state.time;
    const fresh = { usd: 163.42, asOf: 1_762_810_830, stale: false };
    expect(await source.rate()).toEqual(fresh);

    b.state.answer = () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    // Still within the minute: the rate as it was.
    c.state.time = started + 59_999;
    expect(await source.rate()).toEqual(fresh);
    c.state.time = started + 60_000;
    expect(await source.rate()).toEqual({ ...fresh, stale: true });
    c.state.time = started + 599_999;
    expect(await source.rate()).toEqual({ ...fresh, stale: true });
    c.state.time = started + 600_000;
    expect(await source.rate()).toBeNull();
    c.state.time = started + 3_600_000;
    expect(await source.rate()).toBeNull();
    expect(new Set(errors)).toEqual(new Set(["[market] sol-usd: timeout"]));

    // CoinGecko answers again: its rate, no longer stale.
    b.state.answer = () => good(171.01, 1_762_814_445);
    c.state.time += SOL_USD_REFRESH_MS;
    expect(await source.rate()).toEqual({
      usd: 171.01,
      asOf: 1_762_814_445,
      stale: false,
    });
  });

  test("a bad answer after a good one doesn't replace it", async () => {
    const b = coingecko();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    await source.rate();
    b.state.answer = () => json({ solana: { usd: 0, last_updated_at: 1 } });
    c.state.time += SOL_USD_REFRESH_MS;
    expect(await source.rate()).toEqual({
      usd: 163.42,
      asOf: 1_762_810_830,
      stale: true,
    });
    expect(errors).toEqual(["[market] sol-usd: bad_answer"]);
  });
});

describe("a price CoinGecko itself hasn't set for a long time", () => {
  test("older than ten minutes it is no rate: CoinGecko answers, but not with today's price", async () => {
    const c = clock();
    const seconds = () => Math.floor(c.state.time / 1000);
    const b = coingecko(() =>
      good(163.42, seconds() - SOL_USD_STALE_MS / 1000 - 1)
    );
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    expect(await source.rate()).toBeNull();
    expect(errors).toEqual(["[market] sol-usd: old_price"]);

    // Exactly ten minutes old still counts.
    c.state.time += SOL_USD_REFRESH_MS;
    b.state.answer = () => good(164.5, seconds() - SOL_USD_STALE_MS / 1000);
    expect(await source.rate()).toEqual({
      usd: 164.5,
      asOf: seconds() - SOL_USD_STALE_MS / 1000,
      stale: false,
    });
  });

  test("after a good rate, an old price doesn't replace it: the good one is served, marked stale", async () => {
    const c = clock();
    const b = coingecko();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    const first = await source.rate();
    expect(first?.stale).toBe(false);
    c.state.time += SOL_USD_REFRESH_MS;
    // CoinGecko now gives a price from an hour before.
    b.state.answer = () => good(1, Math.floor(c.state.time / 1000) - 3_600);
    expect(await source.rate()).toEqual({ ...first!, stale: true });
    expect(errors).toEqual(["[market] sol-usd: old_price"]);
  });
});

describe("the key", () => {
  test("never appears in an error, a log line or a return value", async () => {
    // Everything that could repeat it: what the network throws, and what
    // CoinGecko answers.
    const refusal = {
      status: { error_code: 10002, error_message: `Invalid API key ${KEY}` },
    };
    const leaks: Array<() => Response | Promise<Response>> = [
      () => {
        throw new TypeError(`fetch failed: header x-cg-pro-api-key: ${KEY}`);
      },
      () =>
        Promise.reject(new Error(`request to CoinGecko with ${KEY} failed`)),
      () => {
        throw new DOMException(`timed out (${KEY})`, "TimeoutError");
      },
      () => json(refusal, 401),
      () => json(refusal),
      () => new Response(`<html>${KEY}</html>`, { status: 200 }),
      () => new Response(`<html>${KEY}</html>`, { status: 502 }),
      // A good answer that repeats it: only the rate is taken from it.
      () =>
        json({
          apiKey: KEY,
          solana: { usd: 163.42, last_updated_at: 1_762_810_830, key: KEY },
        }),
    ];
    const seen: unknown[] = [];
    for (const leak of leaks) {
      const b = coingecko();
      const c = clock();
      const source = createSolUsdSource({
        apiKey: KEY,
        fetchImpl: b.impl,
        now: c.now,
      });
      // Once with nothing to fall back on, once after a good rate.
      for (const warm of [false, true]) {
        if (warm) {
          b.state.answer = () => good();
          c.state.time += SOL_USD_REFRESH_MS;
          seen.push(await source.rate());
        }
        b.state.answer = leak;
        c.state.time += SOL_USD_REFRESH_MS;
        // It never rejects, so no error reaches the caller at all.
        seen.push(await source.rate());
      }
    }
    expect(seen).toHaveLength(leaks.length * 3);
    expect(JSON.stringify(seen)).not.toContain(KEY);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).not.toContain(KEY);
    // The good answer that repeated the key gave exactly a rate.
    expect(seen.at(-1)).toEqual({
      usd: 163.42,
      asOf: 1_762_810_830,
      stale: false,
    });
  });

  test("a key that can't be a header value is not repeated either", async () => {
    // The real fetch refuses such a header and says why.
    const broken = `${KEY}\nx-injected: 1`;
    const source = createSolUsdSource({
      apiKey: broken,
      fetchImpl: (async (_url, init) => {
        new Headers(init?.headers);
        return good();
      }) as typeof fetch,
    });
    expect(await source.rate()).toBeNull();
    expect(errors).toEqual(["[market] sol-usd: unreachable"]);
  });
});
