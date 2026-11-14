import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createBirdeyeGate, type BirdeyeGate } from "./birdeye-gate";
import {
  BIRDEYE_SOL_PRICE_URL,
  createSolUsdSource,
  SOL_USD_REFRESH_MS,
  SOL_USD_STALE_MS,
  SOL_USD_TIMEOUT_MS,
} from "./sol-usd";

/** Stands for Birdeye's API key: it must never show up anywhere but the request's header. */
const KEY = "birdeye-secret-test-key";

type Call = { url: string; init: RequestInit };

/** Birdeye, as far as the source asks it: every call is noted and answered by `answer`. */
function birdeye(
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

/** Birdeye's answer for a price, with the fields the source doesn't read. */
const good = (value = 163.42, updateUnixTime = 1_762_810_830) =>
  json({
    success: true,
    data: {
      value,
      updateUnixTime,
      updateHumanTime: "2026-11-10T21:40:30",
      priceChange24h: -1.2345,
      priceInNative: 1,
    },
  });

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

describe("the request to Birdeye", () => {
  test("SOL's price in dollars, with the key in its header and ten seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const b = birdeye();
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
      expect(url).toBe(
        "https://public-api.birdeye.so/defi/price?address=So11111111111111111111111111111111111111112"
      );
      expect(url).toBe(BIRDEYE_SOL_PRICE_URL);
      expect(init.headers).toEqual({
        "X-API-KEY": KEY,
        "x-chain": "solana",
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
    const b = birdeye();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    c.state.time += 3_600_000;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.calls).toHaveLength(0);
    // An hour on, Birdeye's price is of that hour.
    b.state.answer = () => good(163.42, Math.floor(c.state.time / 1000) - 10);
    await source.rate();
    expect(b.calls).toHaveLength(1);
  });

  test("without a key there is no rate, and nobody is asked", async () => {
    const b = birdeye();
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

describe("how often Birdeye is asked", () => {
  test("once a minute at the most, however many ask", async () => {
    expect(SOL_USD_REFRESH_MS).toBe(60_000);
    const b = birdeye();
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
    const b = birdeye(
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

  test("a failed request counts: Birdeye isn't asked again before the minute is over", async () => {
    const b = birdeye(() => json({ success: false }, 500));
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
    const b = birdeye(() => good(163.42, Math.floor(c.state.time / 1000)));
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

describe("through the server's one way to Birdeye", () => {
  /** A gate that runs each request at once, and notes its turns and whether a request runs in one. */
  function noting() {
    const state = { turns: 0, inside: false };
    const gate: BirdeyeGate = {
      async run(request) {
        state.turns += 1;
        state.inside = true;
        try {
          return await request();
        } finally {
          state.inside = false;
        }
      },
    };
    return { state, gate };
  }

  test("given a gate, the request goes to Birdeye in its turn there, and only then", async () => {
    const g = noting();
    const inTurn: boolean[] = [];
    const b = birdeye(() => {
      inTurn.push(g.state.inside);
      return good();
    });
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
      gate: g.gate,
    });
    expect(await source.rate()).toEqual({
      usd: 163.42,
      asOf: 1_762_810_830,
      stale: false,
    });
    // Once a minute through the gate, as without it.
    c.state.time += SOL_USD_REFRESH_MS - 1;
    for (let i = 0; i < 20; i++) await source.rate();
    expect(g.state.turns).toBe(1);
    c.state.time += 1;
    await source.rate();
    expect(g.state.turns).toBe(2);
    expect(inTurn).toEqual([true, true]);
  });

  test("while another request holds the gate, the rate waits for it, then comes", async () => {
    const gate = createBirdeyeGate({ spacingMs: 0 });
    let release!: () => void;
    const held = gate.run(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        })
    );
    const b = birdeye();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: clock().now,
      gate,
    });
    const rate = source.rate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(b.calls).toHaveLength(0);
    release();
    await held;
    expect(await rate).toEqual({
      usd: 163.42,
      asOf: 1_762_810_830,
      stale: false,
    });
    expect(b.calls).toHaveLength(1);
  });

  test("how old a price may be is reckoned when the request leaves, not when it began to wait", async () => {
    const c = clock();
    let release!: () => void;
    // The gate is held 5 minutes before the request may go.
    const gate: BirdeyeGate = {
      async run(request) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return request();
      },
    };
    const seconds = () => Math.floor(c.state.time / 1000);
    const asked = seconds();
    // A price set 10 minutes and a second before the request leaves: too old
    // then, though not yet when it was asked for.
    const b = birdeye(() =>
      good(163.42, asked + 300 - SOL_USD_STALE_MS / 1000 - 1)
    );
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
      gate,
    });
    const rate = source.rate();
    await new Promise((resolve) => setTimeout(resolve, 0));
    c.state.time += 300_000;
    release();
    expect(await rate).toBeNull();
    expect(errors).toEqual(["[market] sol-usd: old_price"]);
  });

  test("a gate that fails leaves no rate, and the rate still never rejects", async () => {
    const b = birdeye();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: clock().now,
      gate: {
        run: () => Promise.reject(new Error(`gate broken: ${KEY}`)),
      },
    });
    expect(await source.rate()).toBeNull();
    expect(b.calls).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("without a key nobody is asked, and the gate isn't either", async () => {
    const g = noting();
    const b = birdeye();
    const source = createSolUsdSource({
      apiKey: "",
      fetchImpl: b.impl,
      gate: g.gate,
    });
    expect(await source.rate()).toBeNull();
    expect(g.state.turns).toBe(0);
    expect(b.calls).toHaveLength(0);
  });
});

describe("an answer that isn't a rate", () => {
  /** What a source that never had a rate makes of one answer: null, and one line. */
  async function refused(answer: () => Response | Promise<Response>) {
    errors.length = 0;
    const b = birdeye(answer);
    const source = createSolUsdSource({ apiKey: KEY, fetchImpl: b.impl });
    expect(await source.rate()).toBeNull();
    expect(b.calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    return errors[0];
  }

  test("anything but success with a price from $0.01 to $1,000,000 a SOL and its time is a bad answer", async () => {
    const data = { value: 163.42, updateUnixTime: 1_762_810_830 };
    const bad: unknown[] = [
      { success: false, data },
      { success: "true", data },
      { data },
      { success: true },
      { success: true, data: null },
      { success: true, data: [163.42, 1_762_810_830] },
      { success: true, data: { ...data, value: 0 } },
      { success: true, data: { ...data, value: -163.42 } },
      // Outside the rates taken as SOL's (step 10): a cent to a million dollars.
      { success: true, data: { ...data, value: 0.0099 } },
      { success: true, data: { ...data, value: 4e-7 } },
      { success: true, data: { ...data, value: 1_000_000.01 } },
      { success: true, data: { ...data, value: 1e303 } },
      { success: true, data: { ...data, value: "163.42" } },
      { success: true, data: { ...data, value: null } },
      { success: true, data: { updateUnixTime: data.updateUnixTime } },
      { success: true, data: { value: data.value } },
      { success: true, data: { ...data, updateUnixTime: 0 } },
      { success: true, data: { ...data, updateUnixTime: -5 } },
      { success: true, data: { ...data, updateUnixTime: 1_762_810_830.5 } },
      { success: true, data: { ...data, updateUnixTime: "1762810830" } },
      { success: true, data: { ...data, updateUnixTime: 2 ** 60 } },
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
      '{"success":true,"data":{"value":1e999,"updateUnixTime":1762810830}}',
      "<html>Bad gateway</html>",
      "",
    ])
      expect(await refused(() => new Response(text, { status: 200 }))).toBe(
        "[market] sol-usd: bad_answer"
      );
  });

  test("a price at either bound is a rate: a cent and a million dollars a SOL (step 10)", async () => {
    for (const value of [0.01, 1_000_000]) {
      const b = birdeye(() => good(value));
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

describe("when Birdeye stops giving a rate", () => {
  test("the last good rate is served, marked stale, for ten minutes; after that there is none", async () => {
    expect(SOL_USD_STALE_MS).toBe(600_000);
    const b = birdeye();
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

    // Birdeye answers again: its rate, no longer stale.
    b.state.answer = () => good(171.01, 1_762_814_445);
    c.state.time += SOL_USD_REFRESH_MS;
    expect(await source.rate()).toEqual({
      usd: 171.01,
      asOf: 1_762_814_445,
      stale: false,
    });
  });

  test("a bad answer after a good one doesn't replace it", async () => {
    const b = birdeye();
    const c = clock();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    await source.rate();
    b.state.answer = () =>
      json({ success: true, data: { value: 0, updateUnixTime: 1 } });
    c.state.time += SOL_USD_REFRESH_MS;
    expect(await source.rate()).toEqual({
      usd: 163.42,
      asOf: 1_762_810_830,
      stale: true,
    });
    expect(errors).toEqual(["[market] sol-usd: bad_answer"]);
  });
});

describe("a price Birdeye itself hasn't set for a long time", () => {
  test("older than ten minutes it is no rate: Birdeye answers, but not with today's price", async () => {
    const c = clock();
    const seconds = () => Math.floor(c.state.time / 1000);
    const b = birdeye(() =>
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
    const b = birdeye();
    const source = createSolUsdSource({
      apiKey: KEY,
      fetchImpl: b.impl,
      now: c.now,
    });
    const first = await source.rate();
    expect(first?.stale).toBe(false);
    c.state.time += SOL_USD_REFRESH_MS;
    // Birdeye now gives a price from an hour before.
    b.state.answer = () => good(1, Math.floor(c.state.time / 1000) - 3_600);
    expect(await source.rate()).toEqual({ ...first!, stale: true });
    expect(errors).toEqual(["[market] sol-usd: old_price"]);
  });
});

describe("the key", () => {
  test("never appears in an error, a log line or a return value", async () => {
    // Everything that could repeat it: what the network throws, and what
    // Birdeye answers.
    const leaks: Array<() => Response | Promise<Response>> = [
      () => {
        throw new TypeError(`fetch failed: header X-API-KEY: ${KEY}`);
      },
      () => Promise.reject(new Error(`request to Birdeye with ${KEY} failed`)),
      () => {
        throw new DOMException(`timed out (${KEY})`, "TimeoutError");
      },
      () => json({ success: false, message: `Invalid API key ${KEY}` }, 401),
      () => json({ success: false, message: `Invalid API key ${KEY}` }),
      () => new Response(`<html>${KEY}</html>`, { status: 200 }),
      () => new Response(`<html>${KEY}</html>`, { status: 502 }),
      // A good answer that repeats it: only the rate is taken from it.
      () =>
        json({
          success: true,
          apiKey: KEY,
          data: { value: 163.42, updateUnixTime: 1_762_810_830, key: KEY },
        }),
    ];
    const seen: unknown[] = [];
    for (const leak of leaks) {
      const b = birdeye();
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
