import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { ChartSource, MarketTrend } from "../market/types";
import { createBirdeyeGate, type BirdeyeGate } from "./birdeye-gate";
import {
  BIRDEYE_TREND_DAY_URL,
  BIRDEYE_TREND_LINE_URL,
  createMarketTrends,
  SPARK_7D_POINTS,
  SPARK_7D_SECONDS,
  TRENDS_DAY_REFRESH_MS,
  TRENDS_DAY_STALE_MS,
  TRENDS_FORGET_MS,
  TRENDS_LINE_REFRESH_MS,
  TRENDS_LINE_STALE_MS,
  TRENDS_RETRY_MS,
  TRENDS_TIMEOUT_MS,
} from "./market-trends";
import { createSolUsdSource } from "./sol-usd";
import { addressOf } from "./test-market";

/**
 * The live tokens' trends from Birdeye, with a fake Birdeye behind `fetch`,
 * a clock that only moves when a test moves it, and passes that run when a
 * test says so: what is asked for and when, what an answer gives, how long
 * a figure is served, and what is logged.
 */

/** Stands for Birdeye's API key: it must never show up anywhere but the requests' header. */
const KEY = "birdeye-secret-test-key";

/** Three live tokens' mints, as the snapshot names them. */
const A = addressOf(1, 7);
const B = addressOf(1, 12);
const C = addressOf(1, 31);
const NAMES = new Map<string, string>([
  [A, "A"],
  [B, "B"],
  [C, "C"],
]);
const nameOf = (mint: string) => NAMES.get(mint) ?? mint;

/** When the tests begin: the second Birdeye's verified answer was set, 2026-11-14. */
const START = 1_794_664_110_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Birdeye's 24-hour answer, as it was verified on 2026-11-14. */
const dayAnswer = (
  priceChangePercent: unknown = -1.068,
  volumeUSD: unknown = 6_907_567.98
) =>
  json({
    success: true,
    data: {
      isScaledUiToken: false,
      price: 0.2638,
      updateUnixTime: 1_794_664_110,
      updateHumanTime: "2026-11-14T13:48:30",
      volumeUSD,
      volumeChangePercent: -48.3,
      priceChangePercent,
    },
  });

/** `count` points of a line, 4 hours apart, the last at `last` (unix seconds), each 1% above the one before. */
const points = (count: number, last = 1_794_657_600) =>
  Array.from({ length: count }, (_, i) => ({
    address: A,
    unixTime: last - (count - 1 - i) * 14_400,
    value: Number((0.2421 * 1.01 ** i).toFixed(6)),
  }));

/** Birdeye's 7-day answer with these points, as it was verified on 2026-11-14. */
const lineAnswer = (items: unknown = points(42)) =>
  json({
    data: { items, isScaledUiToken: false, multiplier: null },
    success: true,
  });

/** What a token's trend is with the answers above. */
const DAY = { change24hPct: -1.068, volume24hUsd: 6_907_567.98 };
const LINE = points(42).map((point) => point.value);
const FULL: MarketTrend = { ...DAY, spark7d: LINE };

type Call = {
  url: string;
  init: RequestInit;
  kind: "day" | "line";
  mint: string;
};

/** Birdeye, as far as the trends ask it: every call is noted and answered by `answer`. */
function birdeye() {
  const calls: Call[] = [];
  const state = {
    answer: (call: Call): Response | Promise<Response> =>
      call.kind === "day" ? dayAnswer() : lineAnswer(),
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const kind =
      url.pathname === "/defi/price_volume/single"
        ? "day"
        : url.pathname === "/defi/history_price"
          ? "line"
          : null;
    if (!kind) throw new Error("Not a request for a token's trend");
    const call: Call = {
      url: String(input),
      init: init ?? {},
      kind,
      mint: url.searchParams.get("address") ?? "",
    };
    calls.push(call);
    return state.answer(call);
  }) as typeof fetch;
  /** What was asked for, in order: "day A", "line B", … */
  const asked = () => calls.map((call) => `${call.kind} ${nameOf(call.mint)}`);
  return { impl, calls, state, asked };
}

/** A gate that runs every request at once. */
const atOnce: BirdeyeGate = { run: (request) => request() };

/**
 * A source over a fake Birdeye and a clock that only moves when a test
 * moves it. Its passes wait until the test runs them.
 */
function world(
  options: { apiKey?: string; chart?: ChartSource; gate?: BirdeyeGate } = {}
) {
  const b = birdeye();
  const state = { time: START };
  /** The passes started and not yet run. */
  const passes: Array<() => Promise<void>> = [];
  const source = createMarketTrends({
    apiKey: options.apiKey ?? KEY,
    chart: options.chart ?? "birdeye",
    gate: options.gate ?? atOnce,
    fetchImpl: b.impl,
    now: () => state.time,
    inBackground: (pass) => {
      passes.push(pass);
    },
  });
  /** The trends for `mints`, by the names of the tokens. */
  const trends = (...mints: string[]) =>
    Object.fromEntries(
      [...source.trends(mints)].map(([mint, trend]) => [nameOf(mint), trend])
    );
  /** Runs every pass started, to its end. */
  async function run() {
    while (passes.length > 0) await passes.shift()!();
  }
  /** Asks for `mints` and runs the pass that starts: what is asked of Birdeye then. */
  async function pass(...mints: string[]) {
    const before = b.calls.length;
    source.trends(mints);
    await run();
    return b.asked().slice(before);
  }
  return { b, state, source, passes, trends, run, pass };
}

/** Lets what can happen now happen, up to a hundred times over, until `done`. */
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++)
    await new Promise((resolve) => setImmediate(resolve));
  expect(done()).toBe(true);
}

/** Waits on the real clock, up to 3 seconds, until `done`. */
async function eventually(done: () => boolean) {
  for (let i = 0; i < 300 && !done(); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(done()).toBe(true);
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
      /^\[market\] trends: (timeout|unreachable|http_[0-9]{3}|bad_answer|failed|not_started)$/
    );
    expect(line).not.toContain(KEY);
  }
});

describe("the requests to Birdeye", () => {
  test("a token's 24-hour figures and its 7-day line, with the key in the header and ten seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const w = world();
      expect(await w.pass(A)).toEqual(["day A", "line A"]);
      const seconds = START / 1000;
      const [day, line] = w.b.calls;
      expect(day.url).toBe(
        `https://public-api.birdeye.so/defi/price_volume/single?address=${A}&type=24h`
      );
      expect(day.url).toStartWith(`${BIRDEYE_TREND_DAY_URL}?`);
      // The last 7 days up to the request, every 4 hours.
      expect(line.url).toBe(
        `https://public-api.birdeye.so/defi/history_price?address=${A}&address_type=token&type=4H&time_from=${seconds - 604_800}&time_to=${seconds}`
      );
      expect(line.url).toStartWith(`${BIRDEYE_TREND_LINE_URL}?`);
      expect(SPARK_7D_SECONDS).toBe(604_800);
      for (const { url, init } of w.b.calls) {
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
        // The key is in the header and nowhere in the address.
        expect(url).not.toContain(KEY);
      }
      expect(TRENDS_TIMEOUT_MS).toBe(10_000);
      expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
      expect(w.trends(A)).toEqual({ A: FULL });
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("off mainnet, or without a key, nothing is fetched and no token has figures", async () => {
    for (const settings of [
      { chart: "none" as const, apiKey: KEY },
      { chart: "birdeye" as const, apiKey: "" },
      { chart: "none" as const, apiKey: "" },
    ]) {
      const w = world(settings);
      for (let i = 0; i < 5; i++) {
        expect(w.source.trends([A, B, C]).size).toBe(0);
        w.state.time += 5 * HOUR;
      }
      expect(w.passes).toHaveLength(0);
      expect(w.b.calls).toHaveLength(0);
    }
    expect(errors).toEqual([]);
  });

  test("what isn't a mint is never asked for and has no figures; a mint named twice is asked for once", async () => {
    const w = world();
    const odd = [
      "",
      "abc",
      "../../defi/price",
      `${A}&type=1H`,
      `${A} `,
      "1".repeat(31),
      "x".repeat(45),
      42 as unknown as string,
      null as unknown as string,
    ];
    expect(await w.pass(...odd, A, A)).toEqual(["day A", "line A"]);
    expect(w.trends(...odd, A, A)).toEqual({ A: FULL });
    // Not even a list.
    expect(w.source.trends("abc" as unknown as string[]).size).toBe(0);
    expect(w.source.trends(null as unknown as string[]).size).toBe(0);
  });
});

describe("an answer never waits for Birdeye", () => {
  test("the first answer has nothing and starts a pass; the answers after it have what the pass brought", async () => {
    const w = world();
    const first = w.source.trends([A, B]);
    // Answered from what is kept, at once: not a promise.
    expect(first).toBeInstanceOf(Map);
    expect(first.size).toBe(0);
    expect(w.passes).toHaveLength(1);
    expect(w.b.calls).toHaveLength(0);
    await w.run();
    // Nothing to show first, in the order the tokens were asked about.
    expect(w.b.asked()).toEqual(["day A", "line A", "day B", "line B"]);
    expect(w.trends(A, B)).toEqual({ A: FULL, B: FULL });
    // Nothing is due: no pass, and nobody asked.
    expect(w.passes).toHaveLength(0);
    expect(w.b.calls).toHaveLength(4);
    expect(errors).toEqual([]);
  });

  test("the pass runs behind the answers, and the answers meanwhile have what it has brought so far", async () => {
    // The source's own way of running a pass: at once, waited for by nobody.
    const b = birdeye();
    const waiting: Array<() => void> = [];
    let pending = 0;
    let mostPending = 0;
    b.state.answer = (call) =>
      new Promise<Response>((resolve) => {
        pending += 1;
        mostPending = Math.max(mostPending, pending);
        waiting.push(() => {
          pending -= 1;
          resolve(call.kind === "day" ? dayAnswer() : lineAnswer());
        });
      });
    const time = START;
    const source = createMarketTrends({
      apiKey: KEY,
      chart: "birdeye",
      gate: atOnce,
      fetchImpl: b.impl,
      now: () => time,
    });
    const named = () =>
      Object.fromEntries(
        [...source.trends([A, B])].map(([mint, trend]) => [nameOf(mint), trend])
      );
    expect(named()).toEqual({});
    await until(() => waiting.length === 1);
    expect(b.asked()).toEqual(["day A"]);
    waiting.shift()!();
    await until(() => waiting.length === 1);
    expect(named()).toEqual({ A: { ...DAY, spark7d: null } });
    waiting.shift()!();
    await until(() => waiting.length === 1);
    expect(named()).toEqual({ A: FULL });
    waiting.shift()!();
    await until(() => waiting.length === 1);
    waiting.shift()!();
    await until(() => Array.isArray(named().B?.spark7d));
    expect(named()).toEqual({ A: FULL, B: FULL });
    expect(b.asked()).toEqual(["day A", "line A", "day B", "line B"]);
    // One request at a time: the next once the one before was answered.
    expect(mostPending).toBe(1);
  });

  test("one pass at a time: answers while one runs start no other, and it takes in the mints they name", async () => {
    const w = world();
    w.source.trends([A]);
    expect(w.passes).toHaveLength(1);
    // More answers, a new token and hours later: still the one pass.
    w.source.trends([A, B]);
    w.state.time += 5 * HOUR;
    w.source.trends([A, B]);
    expect(w.passes).toHaveLength(1);
    await w.run();
    expect(w.b.asked()).toEqual(["day A", "line A", "day B", "line B"]);
    // Once it has ended, the next answer that finds a figure due starts the next.
    w.source.trends([A, B]);
    expect(w.passes).toHaveLength(0);
    w.state.time += TRENDS_DAY_REFRESH_MS;
    w.source.trends([A, B]);
    expect(w.passes).toHaveLength(1);
  });

  test("a pass asks for each figure once at the most, even where the clock makes it look due again", async () => {
    // A clock that goes back a second after each request: what was just
    // asked for looks as if it had been asked for later than now.
    const clock: { state?: { time: number } } = {};
    const gate: BirdeyeGate = {
      async run(request) {
        const answer = await request();
        clock.state!.time -= 1_000;
        return answer;
      },
    };
    const w = world({ gate });
    clock.state = w.state;
    expect(await w.pass(A, B)).toEqual(["day A", "line A", "day B", "line B"]);
  });
});

describe("how often each figure is asked for", () => {
  test("the 24-hour figures every hour, the line every 4 hours", async () => {
    expect(TRENDS_DAY_REFRESH_MS).toBe(3_600_000);
    expect(TRENDS_LINE_REFRESH_MS).toBe(14_400_000);
    const w = world();
    expect(await w.pass(A, B)).toEqual(["day A", "line A", "day B", "line B"]);
    for (let hour = 1; hour <= 8; hour++) {
      w.state.time = START + hour * HOUR - 1;
      expect(await w.pass(A, B)).toEqual([]);
      w.state.time += 1;
      // Every 4 hours the lines too, before the 24-hour figures: they are
      // the older, 4 hours to the 24-hour ones' one.
      expect(await w.pass(A, B)).toEqual(
        hour % 4 === 0
          ? ["line A", "line B", "day A", "day B"]
          : ["day A", "day B"]
      );
    }
    expect(w.trends(A, B)).toEqual({ A: FULL, B: FULL });
  });

  test("nothing to show first, in the order the tokens were first asked about; then the oldest", async () => {
    const w = world();
    expect(await w.pass(A)).toEqual(["day A", "line A"]);
    w.state.time = START + 20 * MINUTE;
    expect(await w.pass(B, A)).toEqual(["day B", "line B"]);
    // Two hours on, with nobody asking in between: both 24-hour figures
    // are due, and C is new. C first, then A's (2 hours old), then B's.
    w.state.time = START + 2 * HOUR;
    expect(await w.pass(B, C, A)).toEqual([
      "day C",
      "line C",
      "day A",
      "day B",
    ]);
  });
});

describe("when Birdeye fails", () => {
  test("a 429 stops the pass; the next starts a minute later and picks up the rest", async () => {
    expect(TRENDS_RETRY_MS).toBe(60_000);
    const w = world();
    let refuse = true;
    w.b.state.answer = (call) =>
      call.kind === "line" && refuse
        ? json({ success: false, message: "Too many requests" }, 429)
        : call.kind === "day"
          ? dayAnswer()
          : lineAnswer();
    expect(await w.pass(A, B, C)).toEqual(["day A", "line A"]);
    expect(errors).toEqual(["[market] trends: http_429"]);
    expect(w.trends(A, B, C)).toEqual({ A: { ...DAY, spark7d: null } });
    // Within the minute no pass starts, however many answers there are.
    w.state.time = START + TRENDS_RETRY_MS - 1;
    for (let i = 0; i < 10; i++) w.source.trends([A, B, C]);
    expect(w.passes).toHaveLength(0);
    refuse = false;
    w.state.time = START + TRENDS_RETRY_MS;
    // The rest, then the figure the last pass stopped at.
    expect(await w.pass(A, B, C)).toEqual([
      "day B",
      "line B",
      "day C",
      "line C",
      "line A",
    ]);
    expect(w.trends(A, B, C)).toEqual({ A: FULL, B: FULL, C: FULL });
  });

  test("every failure of Birdeye or of the way there stops the pass, logged as a code", async () => {
    const stoppers: Array<[() => Response | Promise<Response>, string]> = [
      [() => json({}, 429), "http_429"],
      [() => json({ message: "Unauthorized" }, 401), "http_401"],
      [() => json({}, 500), "http_500"],
      [
        () => new Response("<html>Bad gateway</html>", { status: 502 }),
        "http_502",
      ],
      [() => json({}, 503), "http_503"],
      [
        () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
        "timeout",
      ],
      [
        () =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.reject(
                new DOMException("The operation timed out.", "TimeoutError")
              ),
          } as unknown as Response),
        "timeout",
      ],
      [
        () => {
          throw new TypeError("fetch failed");
        },
        "unreachable",
      ],
      [
        () => {
          throw new TypeError("redirect mode is set to error");
        },
        "unreachable",
      ],
    ];
    for (const [answer, code] of stoppers) {
      errors.length = 0;
      const w = world();
      w.b.state.answer = answer;
      expect(await w.pass(A, B)).toEqual(["day A"]);
      expect(errors).toEqual([`[market] trends: ${code}`]);
      expect(w.trends(A, B)).toEqual({});
    }
  });

  test("a token's bad answer doesn't stop the pass: that figure is asked for again when its interval comes round", async () => {
    const w = world();
    w.b.state.answer = (call) =>
      call.mint === A
        ? call.kind === "day"
          ? json({ success: false, message: "Token not found" }, 400)
          : json({ success: false })
        : call.kind === "day"
          ? dayAnswer()
          : lineAnswer();
    expect(await w.pass(A, B)).toEqual(["day A", "line A", "day B", "line B"]);
    expect(errors).toEqual([
      "[market] trends: http_400",
      "[market] trends: bad_answer",
    ]);
    expect(w.trends(A, B)).toEqual({ B: FULL });
    // Nothing is due until the hour is over: A isn't asked for again before.
    w.state.time = START + HOUR - 1;
    expect(await w.pass(A, B)).toEqual([]);
    w.state.time = START + HOUR;
    expect(await w.pass(A, B)).toEqual(["day A", "day B"]);
    // Four hours in, A's line is due again too. B's 24-hour figures, 3 hours
    // old with nobody asking in between, have nothing to show any more
    // either: they go with A's, before B's line.
    w.state.time = START + 4 * HOUR;
    expect(await w.pass(A, B)).toEqual(["day A", "line A", "day B", "line B"]);
  });

  test("another status that isn't a success is the token's too, whatever comes with it", async () => {
    for (const status of [400, 403, 404, 422]) {
      errors.length = 0;
      const w = world();
      w.b.state.answer = (call) =>
        call.mint === A
          ? json({ success: true, data: DAY }, status)
          : call.kind === "day"
            ? dayAnswer()
            : lineAnswer();
      expect(await w.pass(A, B)).toEqual([
        "day A",
        "line A",
        "day B",
        "line B",
      ]);
      expect(errors).toEqual([`[market] trends: http_${status}`]);
    }
  });

  test("each failure is logged once a pass, however many tokens it hits", async () => {
    const w = world();
    w.b.state.answer = () => new Response("<html>oops</html>", { status: 200 });
    expect(await w.pass(A, B, C)).toHaveLength(6);
    expect(errors).toEqual(["[market] trends: bad_answer"]);
    w.state.time = START + HOUR;
    expect(await w.pass(A, B, C)).toEqual(["day A", "day B", "day C"]);
    expect(errors).toEqual([
      "[market] trends: bad_answer",
      "[market] trends: bad_answer",
    ]);
  });

  test("a figure that always fails can't hold the others up: it waits behind them", async () => {
    const w = world();
    // A's line never comes in time.
    w.b.state.answer = (call) => {
      if (call.mint === A && call.kind === "line")
        throw new DOMException("The operation timed out.", "TimeoutError");
      return call.kind === "day" ? dayAnswer() : lineAnswer();
    };
    expect(await w.pass(A, B, C)).toEqual(["day A", "line A"]);
    w.state.time += TRENDS_RETRY_MS;
    expect(await w.pass(A, B, C)).toEqual([
      "day B",
      "line B",
      "day C",
      "line C",
      "line A",
    ]);
    // Then it alone, a minute after each pass it stopped.
    w.state.time += TRENDS_RETRY_MS - 1;
    expect(await w.pass(A, B, C)).toEqual([]);
    w.state.time += 1;
    expect(await w.pass(A, B, C)).toEqual(["line A"]);
    expect(w.trends(A, B, C)).toEqual({
      A: { ...DAY, spark7d: null },
      B: FULL,
      C: FULL,
    });
  });

  test("a gate that fails ends the pass, logged as a code; the next starts a minute later", async () => {
    let broken = true;
    const gate: BirdeyeGate = {
      run: (request) =>
        broken ? Promise.reject(new Error(`gate: ${KEY}`)) : request(),
    };
    const w = world({ gate });
    expect(await w.pass(A)).toEqual([]);
    expect(errors).toEqual(["[market] trends: failed"]);
    broken = false;
    w.state.time += TRENDS_RETRY_MS - 1;
    expect(await w.pass(A)).toEqual([]);
    w.state.time += 1;
    expect(await w.pass(A)).toEqual(["day A", "line A"]);
  });

  test("a pass that can't be started is logged, and the next answer tries again", async () => {
    const b = birdeye();
    let refuse = true;
    const source = createMarketTrends({
      apiKey: KEY,
      chart: "birdeye",
      gate: atOnce,
      fetchImpl: b.impl,
      now: () => START,
      inBackground: (pass) => {
        if (refuse) throw new Error("no room");
        void pass();
      },
    });
    expect(source.trends([A]).size).toBe(0);
    expect(errors).toEqual(["[market] trends: not_started"]);
    refuse = false;
    source.trends([A]);
    await until(() => Array.isArray(source.trends([A]).get(A)?.spark7d));
    expect(source.trends([A]).get(A)).toEqual(FULL);
    expect(b.calls).toHaveLength(2);
  });
});

describe("how long figures are served", () => {
  test("after failed refreshes: the 24-hour figures until they are 3 hours old, the line until it is 12 hours old", async () => {
    expect(TRENDS_DAY_STALE_MS).toBe(3 * HOUR);
    expect(TRENDS_LINE_STALE_MS).toBe(12 * HOUR);
    const w = world();
    await w.pass(A);
    // From now on Birdeye fails every time.
    w.b.state.answer = () => json({}, 503);
    w.state.time = START + HOUR;
    expect(await w.pass(A)).toEqual(["day A"]);
    w.state.time = START + 3 * HOUR - 1;
    expect(await w.pass(A)).toEqual(["day A"]);
    expect(w.trends(A)).toEqual({ A: FULL });
    w.state.time = START + 3 * HOUR;
    expect(w.trends(A)).toEqual({
      A: { change24hPct: null, volume24hUsd: null, spark7d: LINE },
    });
    w.state.time = START + 12 * HOUR - 1;
    expect(w.trends(A)).toEqual({
      A: { change24hPct: null, volume24hUsd: null, spark7d: LINE },
    });
    // With no figure left, the token has no trend.
    w.state.time = START + 12 * HOUR;
    expect(w.trends(A)).toEqual({});
  });

  test("a refresh that works replaces the figures; a bad answer leaves the last good ones", async () => {
    const w = world();
    await w.pass(A);
    w.b.state.answer = (call) =>
      call.kind === "day" ? dayAnswer(12.5, 1_000) : lineAnswer();
    w.state.time = START + HOUR;
    await w.pass(A);
    const later = { change24hPct: 12.5, volume24hUsd: 1_000, spark7d: LINE };
    expect(w.trends(A)).toEqual({ A: later });
    w.b.state.answer = () => json({ success: true, data: null, message: KEY });
    w.state.time = START + 2 * HOUR;
    expect(await w.pass(A)).toEqual(["day A"]);
    expect(w.trends(A)).toEqual({ A: later });
    expect(errors).toEqual(["[market] trends: bad_answer"]);
  });

  test('a figure from "later" than the clock is of no known age: not served, and asked for again', async () => {
    const w = world();
    await w.pass(A);
    w.state.time = START - MINUTE;
    expect(w.trends(A)).toEqual({});
    expect(w.passes).toHaveLength(1);
    await w.run();
    expect(w.b.asked()).toEqual(["day A", "line A", "day A", "line A"]);
    expect(w.trends(A)).toEqual({ A: FULL });
  });
});

describe("what isn't a figure is none", () => {
  /** What one 24-hour answer gives a token, its line being good. */
  async function day(answer: () => Response) {
    const w = world();
    w.b.state.answer = (call) =>
      call.kind === "day" ? answer() : lineAnswer();
    await w.pass(A);
    return w.trends(A).A;
  }

  test("a change is a finite number, a volume one from 0; whatever else is null", async () => {
    expect(await day(() => dayAnswer(0, 0))).toEqual({
      change24hPct: 0,
      volume24hUsd: 0,
      spark7d: LINE,
    });
    expect(await day(() => dayAnswer(1_250.5, 3))).toEqual({
      change24hPct: 1_250.5,
      volume24hUsd: 3,
      spark7d: LINE,
    });
    const nulls: Array<[unknown, unknown]> = [
      ["-1.068", "6907567.98"],
      [null, null],
      [true, -0.01],
      [[1], { usd: 5 }],
      [{}, -6_907_567.98],
    ];
    for (const [change, volume] of nulls)
      expect(await day(() => dayAnswer(change, volume))).toEqual({
        change24hPct: null,
        volume24hUsd: null,
        spark7d: LINE,
      });
    // Too large to be a number: JSON reads it as Infinity.
    expect(
      await day(
        () =>
          new Response(
            '{"success":true,"data":{"priceChangePercent":1e999,"volumeUSD":-1e999}}'
          )
      )
    ).toEqual({ change24hPct: null, volume24hUsd: null, spark7d: LINE });
    // Without them at all.
    expect(await day(() => json({ success: true, data: {} }))).toEqual({
      change24hPct: null,
      volume24hUsd: null,
      spark7d: LINE,
    });
    expect(await day(() => dayAnswer(-1.068, "lots"))).toEqual({
      change24hPct: -1.068,
      volume24hUsd: null,
      spark7d: LINE,
    });
    expect(errors).toEqual([]);
  });

  test("anything but success with its data is a bad answer: no figures from it", async () => {
    const data = { priceChangePercent: -1.068, volumeUSD: 6_907_567.98 };
    const bad: unknown[] = [
      { success: false, data },
      { success: "true", data },
      { data },
      { success: true },
      { success: true, data: null },
      { success: true, data: [data] },
      null,
      [],
      "-1.068",
      -1.068,
    ];
    for (const body of bad) {
      errors.length = 0;
      expect(await day(() => json(body))).toEqual({
        change24hPct: null,
        volume24hUsd: null,
        spark7d: LINE,
      });
      expect(errors).toEqual(["[market] trends: bad_answer"]);
    }
    for (const text of ["<html>Bad gateway</html>", ""]) {
      errors.length = 0;
      await day(() => new Response(text, { status: 200 }));
      expect(errors).toEqual(["[market] trends: bad_answer"]);
    }
  });

  /** What one 7-day answer gives a token, its 24-hour figures being good. */
  async function line(answer: () => Response) {
    const w = world();
    w.b.state.answer = (call) =>
      call.kind === "line" ? answer() : dayAnswer();
    await w.pass(A);
    return w.trends(A).A?.spark7d;
  }

  test("the line: prices above 0 with their times, in order of time, one per time, the newest 42", async () => {
    expect(SPARK_7D_POINTS).toBe(42);
    const all = points(50);
    const prices = all.map((point) => point.value);
    // More than 42: the newest 42, whatever order they came in.
    expect(await line(() => lineAnswer([...all].reverse()))).toEqual(
      prices.slice(-42)
    );
    // A time given twice is one point.
    const four = points(4);
    expect(
      await line(() =>
        lineAnswer([
          four[0],
          four[1],
          { ...four[1], value: 9 },
          four[2],
          four[3],
        ])
      )
    ).toEqual(four.map((point) => point.value));
    // Points that aren't points are left out.
    const [p, q, r] = points(3);
    const broken = [
      { ...p, value: 0 },
      { ...p, value: -0.25 },
      { ...p, value: "0.25" },
      { ...p, value: null },
      { address: A, unixTime: p.unixTime },
      { ...q, unixTime: q.unixTime + 0.5 },
      { ...q, unixTime: String(q.unixTime) },
      { ...q, unixTime: -14_400 },
      { ...q, unixTime: 0 },
      { value: q.value },
      null,
      "point",
      [r.unixTime, r.value],
    ];
    expect(await line(() => lineAnswer([...broken, q, r]))).toEqual([
      q.value,
      r.value,
    ]);
    // Too large to be a number: JSON reads it as Infinity.
    expect(
      await line(
        () =>
          new Response(
            `{"success":true,"data":{"items":[{"unixTime":1,"value":1e999},{"unixTime":2,"value":0.5},{"unixTime":3,"value":0.6}]}}`
          )
      )
    ).toEqual([0.5, 0.6]);
    expect(errors).toEqual([]);
  });

  test("fewer than 2 good points are no line, and answered as such", async () => {
    for (const items of [[], points(1), [{ ...points(1)[0], value: 0 }]])
      expect(await line(() => lineAnswer(items))).toBeNull();
    expect(errors).toEqual([]);
  });

  test("a line answer without its list of points is a bad answer", async () => {
    for (const body of [
      { success: true, data: { items: null } },
      { success: true, data: { items: {} } },
      { success: true, data: {} },
      { success: true, data: points(42) },
      { success: false, data: { items: points(42) } },
      { data: { items: points(42) } },
    ]) {
      errors.length = 0;
      expect(await line(() => json(body))).toBeNull();
      expect(errors).toEqual(["[market] trends: bad_answer"]);
    }
  });

  test("a token with no figure at all has no trend; one with some has those, and null for the rest", async () => {
    const w = world();
    w.b.state.answer = (call) => {
      if (call.kind === "day")
        return call.mint === A ? dayAnswer() : dayAnswer(null, null);
      return call.mint === B ? lineAnswer() : lineAnswer(points(1));
    };
    await w.pass(A, B, C);
    expect(w.trends(A, B, C)).toEqual({
      A: { ...DAY, spark7d: null },
      B: { change24hPct: null, volume24hUsd: null, spark7d: LINE },
    });
  });

  test("what an answer gives is a copy: changing it changes nothing kept", async () => {
    const w = world();
    await w.pass(A);
    const first = w.source.trends([A]).get(A)!;
    first.spark7d!.length = 0;
    first.change24hPct = 99;
    expect(w.trends(A)).toEqual({ A: FULL });
  });
});

describe("mints no longer asked about", () => {
  test("are forgotten once answers have gone on 10 minutes without them, and asked for no more", async () => {
    expect(TRENDS_FORGET_MS).toBe(600_000);
    const w = world();
    await w.pass(A, B);
    // Answers that name A alone, for just under 10 minutes: B is kept.
    w.state.time = START + TRENDS_FORGET_MS - 1;
    w.source.trends([A]);
    expect(w.trends(A, B)).toEqual({ A: FULL, B: FULL });
    // Named just now: 10 minutes from here.
    const named = w.state.time;
    w.state.time = named + TRENDS_FORGET_MS;
    w.source.trends([A]);
    // B is new again: nothing to show, and asked for anew.
    expect(w.trends(A, B)).toEqual({ A: FULL });
    expect(w.passes).toHaveLength(1);
    await w.run();
    expect(w.b.asked().slice(4)).toEqual(["day B", "line B"]);
  });

  test("a forgotten token's figures aren't asked for", async () => {
    const w = world();
    await w.pass(A, B);
    w.state.time = START + TRENDS_FORGET_MS;
    w.source.trends([A]);
    w.state.time = START + 4 * HOUR;
    expect(await w.pass(A)).toEqual(["day A", "line A"]);
  });

  test("nothing is forgotten while nobody asks", async () => {
    const w = world();
    await w.pass(A, B);
    // Two hours without an answer: both still there, their figures served.
    w.state.time = START + 2 * HOUR;
    expect(w.trends(A, B)).toEqual({ A: FULL, B: FULL });
  });
});

describe("through the server's one way to Birdeye", () => {
  test("every request goes through the gate, in a turn of its own", async () => {
    const state = { turns: 0, inside: false };
    const gate: BirdeyeGate = {
      async run(request) {
        state.turns += 1;
        expect(state.inside).toBe(false);
        state.inside = true;
        try {
          return await request();
        } finally {
          state.inside = false;
        }
      },
    };
    const w = world({ gate });
    const inTurn: boolean[] = [];
    w.b.state.answer = (call) => {
      inTurn.push(state.inside);
      return call.kind === "day" ? dayAnswer() : lineAnswer();
    };
    await w.pass(A, B);
    expect(state.turns).toBe(4);
    expect(inTurn).toEqual([true, true, true, true]);
  });

  test("the rate and the trends wait in the one gate: one request at a time, spaced out", async () => {
    const gate = createBirdeyeGate({ spacingMs: 30 });
    /** Each request's start and end, in milliseconds. */
    const spans: Array<{ what: string; start: number; end: number }> = [];
    const impl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const span = { what: url.pathname, start: performance.now(), end: 0 };
      spans.push(span);
      await new Promise((resolve) => setTimeout(resolve, 5));
      span.end = performance.now();
      if (url.pathname === "/defi/price")
        return json({
          success: true,
          data: {
            value: 163.42,
            updateUnixTime: Math.floor(Date.now() / 1000),
          },
        });
      return url.pathname === "/defi/price_volume/single"
        ? dayAnswer()
        : lineAnswer();
    }) as typeof fetch;
    const rate = createSolUsdSource({ apiKey: KEY, fetchImpl: impl, gate });
    const trends = createMarketTrends({
      apiKey: KEY,
      chart: "birdeye",
      gate,
      fetchImpl: impl,
    });
    trends.trends([A, B]);
    const asked = await rate.rate();
    expect(asked?.usd).toBe(163.42);
    await eventually(
      () => spans.length === 5 && spans.every((span) => span.end > 0)
    );
    for (let i = 1; i < spans.length; i++) {
      // Never two at once, and a start 30 ms after the last at the least
      // (a timer fires its time or later, give or take a millisecond).
      expect(spans[i].start).toBeGreaterThanOrEqual(spans[i - 1].end);
      expect(spans[i].start - spans[i - 1].start).toBeGreaterThanOrEqual(29);
    }
  });
});

describe("the key", () => {
  test("never appears in a log line, a figure or an address", async () => {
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
    ];
    const seen: unknown[] = [];
    for (const leak of leaks) {
      const w = world();
      w.b.state.answer = leak;
      await w.pass(A);
      seen.push(w.trends(A));
      for (const call of w.b.calls) expect(call.url).not.toContain(KEY);
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).not.toContain(KEY);
    expect(JSON.stringify(seen)).not.toContain(KEY);
  });

  test("a good answer that repeats it gives its figures and nothing else", async () => {
    const w = world();
    w.b.state.answer = (call) =>
      call.kind === "day"
        ? json({
            success: true,
            apiKey: KEY,
            data: {
              priceChangePercent: -1.068,
              volumeUSD: 6_907_567.98,
              key: KEY,
            },
          })
        : json({
            success: true,
            data: {
              items: points(42).map((point) => ({ ...point, key: KEY })),
              key: KEY,
            },
          });
    await w.pass(A);
    const trend = w.source.trends([A]).get(A)!;
    expect(trend).toEqual(FULL);
    expect(Object.keys(trend).sort()).toEqual([
      "change24hPct",
      "spark7d",
      "volume24hUsd",
    ]);
    expect(JSON.stringify(trend)).not.toContain(KEY);
  });

  test("a key that can't be a header value is not repeated either", async () => {
    const broken = `${KEY}\nx-injected: 1`;
    const passes: Array<() => Promise<void>> = [];
    const source = createMarketTrends({
      apiKey: broken,
      chart: "birdeye",
      gate: atOnce,
      // The real fetch refuses such a header and says why.
      fetchImpl: (async (_url, init) => {
        new Headers(init?.headers);
        return dayAnswer();
      }) as typeof fetch,
      now: () => START,
      inBackground: (pass) => {
        passes.push(pass);
      },
    });
    source.trends([A]);
    await passes.shift()!();
    expect(errors).toEqual(["[market] trends: unreachable"]);
  });
});
