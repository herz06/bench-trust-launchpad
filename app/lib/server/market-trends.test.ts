import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { MarketTrend } from "../market/types";
import { COINGECKO_ONCHAIN_URL, COINGECKO_TIMEOUT_MS } from "./coingecko";
import type { Cluster } from "./env";
import {
  createMarketTrends,
  SPARK_7D_POINTS,
  SPARK_7D_SECONDS,
  TRENDS_DAY_EMPTY_REFRESH_MS,
  TRENDS_DAY_REFRESH_MS,
  TRENDS_DAY_STALE_MS,
  TRENDS_FORGET_MS,
  TRENDS_LINE_REFRESH_MS,
  TRENDS_LINE_STALE_MS,
  TRENDS_NEW_DAY_EMPTY_REFRESH_MS,
  TRENDS_NEW_DAY_REFRESH_MS,
  TRENDS_NEW_TOKEN_MS,
  TRENDS_RETRY_MS,
} from "./market-trends";
import { addressOf } from "./test-market";

/**
 * The live tokens' trends from GeckoTerminal through CoinGecko's API, with
 * a fake CoinGecko behind `fetch`, a clock that only moves when a test
 * moves it, and passes that run when a test says so: what is asked for and
 * when, what an answer gives, how long a figure is served, and what is
 * logged.
 */

/** Stands for CoinGecko's API key: it must never show up anywhere but the requests' header. */
const KEY = "coingecko-secret-test-key";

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

/** When the tests begin: a moment of 2026-11-14. */
const START = 1_794_664_110_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/**
 * CoinGecko's 24-hour answer for `mint`, in the shape GeckoTerminal gave
 * for the trial tokens on 2026-12-02: each list by address, each figure a
 * decimal number in a string.
 */
const dayAnswer = (
  mint: string,
  change: unknown = "-1.068",
  volume: unknown = "6907567.98"
) =>
  json({
    data: {
      id: "5c5a5a43-87b5-4e0c-9d3d-4d1b2f1d7a10",
      type: "simple_token_price",
      attributes: {
        token_prices: { [mint]: "0.000344834864350831" },
        h24_volume_usd: { [mint]: volume },
        h24_price_change_percentage: { [mint]: change },
        last_trade_timestamp: { [mint]: "1794663900" },
      },
    },
  });

/** Its answer where GeckoTerminal doesn't know the token (yet), as it gave one on 2026-12-02: lists that name nobody. */
const noneAnswer = () =>
  json({
    data: {
      id: "fa294478-a702-4b6e-8e1d-961f39d72d88",
      type: "simple_token_price",
      attributes: {
        token_prices: {},
        h24_volume_usd: {},
        h24_price_change_percentage: {},
        last_trade_timestamp: {},
      },
    },
  });

/** The closes of `count` candles in a row, each 1% above the one before. */
const closes = (count: number) =>
  Array.from({ length: count }, (_, i) =>
    Number((0.2421 * 1.01 ** i).toFixed(6))
  );

/**
 * `count` candles of 4 hours, newest first as CoinGecko gives them, the
 * newest beginning at `last` (unix seconds): [time, open, high, low, close,
 * volume], each opening where the one before closed.
 */
const candles = (count: number, last = 1_794_657_600) => {
  const prices = closes(count);
  return prices
    .map((close, i) => {
      const open = i === 0 ? 0.24 : prices[i - 1];
      return [
        last - (count - 1 - i) * 14_400,
        open,
        close * 1.004,
        open * 0.996,
        close,
        1_000 + i,
      ];
    })
    .reverse();
};

/** CoinGecko's 7-day answer with these candles, in the shape its docs give. */
const lineAnswer = (list: unknown = candles(42)) =>
  json({
    data: {
      id: "b6a2cdd8-8b57-4b7a-9a6f-0e8f4c6b3c21",
      type: "ohlcv_request_response",
      attributes: { ohlcv_list: list },
    },
    meta: {
      base: { address: A, name: "TT 7", symbol: "TT7" },
      quote: {
        address: "So11111111111111111111111111111111111111112",
        name: "Wrapped SOL",
        symbol: "SOL",
      },
    },
  });

/** What a token's trend is with the answers above. */
const DAY = { change24hPct: -1.068, volume24hUsd: 6_907_567.98 };
const LINE = closes(42);
const FULL: MarketTrend = { ...DAY, spark7d: LINE };

type Call = {
  url: string;
  init: RequestInit;
  kind: "day" | "line";
  mint: string;
};

/** CoinGecko, as far as the trends ask it: every call is noted and answered by `answer`. */
function coingecko() {
  const calls: Call[] = [];
  const state = {
    answer: (call: Call): Response | Promise<Response> =>
      call.kind === "day" ? dayAnswer(call.mint) : lineAnswer(),
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const day =
      /^\/api\/v3\/onchain\/simple\/networks\/solana\/token_price\/([^/]+)$/.exec(
        url.pathname
      );
    const line =
      /^\/api\/v3\/onchain\/networks\/solana\/tokens\/([^/]+)\/ohlcv\/hour$/.exec(
        url.pathname
      );
    const found = day ?? line;
    if (url.origin !== "https://pro-api.coingecko.com" || !found)
      throw new Error("Not a request for a token's trend");
    const call: Call = {
      url: String(input),
      init: init ?? {},
      kind: day ? "day" : "line",
      mint: decodeURIComponent(found[1]),
    };
    calls.push(call);
    return state.answer(call);
  }) as typeof fetch;
  /** What was asked for, in order: "day A", "line B", … */
  const asked = () => calls.map((call) => `${call.kind} ${nameOf(call.mint)}`);
  return { impl, calls, state, asked };
}

/**
 * A source over a fake CoinGecko and a clock that only moves when a test
 * moves it. Its passes wait until the test runs them.
 */
function world(options: { apiKey?: string; cluster?: Cluster } = {}) {
  const api = coingecko();
  const state = { time: START };
  /** The passes started and not yet run. */
  const passes: Array<() => Promise<void>> = [];
  const source = createMarketTrends({
    apiKey: options.apiKey ?? KEY,
    cluster: options.cluster ?? "mainnet",
    fetchImpl: api.impl,
    now: () => state.time,
    inBackground: (pass) => {
      passes.push(pass);
    },
  });
  /** Asks for `mint`, launched at `launched` (unix milliseconds), and runs the pass that starts: what is asked of CoinGecko then. */
  async function launched(mint: string, launched: number) {
    const before = api.calls.length;
    source.trends([mint], new Map([[mint, launched / 1000]]));
    await run();
    return api.asked().slice(before);
  }
  /** The trends for `mints`, by the names of the tokens. */
  const trends = (...mints: string[]) =>
    Object.fromEntries(
      [...source.trends(mints)].map(([mint, trend]) => [nameOf(mint), trend])
    );
  /** Runs every pass started, to its end. */
  async function run() {
    while (passes.length > 0) await passes.shift()!();
  }
  /** Asks for `mints` and runs the pass that starts: what is asked of CoinGecko then. */
  async function pass(...mints: string[]) {
    const before = api.calls.length;
    source.trends(mints);
    await run();
    return api.asked().slice(before);
  }
  return { api, state, source, passes, trends, run, pass, launched };
}

/** Lets what can happen now happen, up to a hundred times over, until `done`. */
async function until(done: () => boolean) {
  for (let i = 0; i < 100 && !done(); i++)
    await new Promise((resolve) => setImmediate(resolve));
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

describe("the requests to CoinGecko", () => {
  test("a token's 24-hour figures and its 7-day line, with the key in the header and ten seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const w = world();
      expect(await w.pass(A)).toEqual(["day A", "line A"]);
      const [day, line] = w.api.calls;
      // The 24-hour change and volume, from a pool no longer active too
      // where no other has them.
      expect(day.url).toBe(
        `https://pro-api.coingecko.com/api/v3/onchain/simple/networks/solana/token_price/${A}?include_24hr_price_change=true&include_24hr_vol=true&include_inactive_source=true`
      );
      // The newest 42 candles of 4 hours, in dollars, the gaps between
      // trades filled.
      expect(line.url).toBe(
        `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/tokens/${A}/ohlcv/hour?aggregate=4&limit=42&currency=usd&include_empty_intervals=true&include_inactive_source=true`
      );
      for (const { url, init } of w.api.calls) {
        expect(url).toStartWith(`${COINGECKO_ONCHAIN_URL}/`);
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
        // The key is in the header and nowhere in the address.
        expect(url).not.toContain(KEY);
      }
      expect(COINGECKO_TIMEOUT_MS).toBe(10_000);
      expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
      expect(w.trends(A)).toEqual({ A: FULL });
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("off mainnet, or without a key, nothing is fetched and no token has figures", async () => {
    for (const settings of [
      { cluster: "devnet" as const, apiKey: KEY },
      { cluster: "localnet" as const, apiKey: KEY },
      { cluster: "mainnet" as const, apiKey: "" },
      { cluster: "devnet" as const, apiKey: "" },
    ]) {
      const w = world(settings);
      for (let i = 0; i < 5; i++) {
        expect(w.source.trends([A, B, C]).size).toBe(0);
        w.state.time += 5 * HOUR;
      }
      expect(w.passes).toHaveLength(0);
      expect(w.api.calls).toHaveLength(0);
    }
    expect(errors).toEqual([]);
  });

  test("what isn't a mint is never asked for and has no figures; a mint named twice is asked for once", async () => {
    const w = world();
    const odd = [
      "",
      "abc",
      "../../simple/networks",
      `${A}?include_24hr_vol=true`,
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

describe("an answer never waits for CoinGecko", () => {
  test("the first answer has nothing and starts a pass; the answers after it have what the pass brought", async () => {
    const w = world();
    const first = w.source.trends([A, B]);
    // Answered from what is kept, at once: not a promise.
    expect(first).toBeInstanceOf(Map);
    expect(first.size).toBe(0);
    expect(w.passes).toHaveLength(1);
    expect(w.api.calls).toHaveLength(0);
    await w.run();
    // Nothing to show first, in the order the tokens were asked about.
    expect(w.api.asked()).toEqual(["day A", "line A", "day B", "line B"]);
    expect(w.trends(A, B)).toEqual({ A: FULL, B: FULL });
    // Nothing is due: no pass, and nobody asked.
    expect(w.passes).toHaveLength(0);
    expect(w.api.calls).toHaveLength(4);
    expect(errors).toEqual([]);
  });

  test("the pass runs behind the answers, and the answers meanwhile have what it has brought so far", async () => {
    // The source's own way of running a pass: at once, waited for by nobody.
    const api = coingecko();
    const waiting: Array<() => void> = [];
    let pending = 0;
    let mostPending = 0;
    api.state.answer = (call) =>
      new Promise<Response>((resolve) => {
        pending += 1;
        mostPending = Math.max(mostPending, pending);
        waiting.push(() => {
          pending -= 1;
          resolve(call.kind === "day" ? dayAnswer(call.mint) : lineAnswer());
        });
      });
    const time = START;
    const source = createMarketTrends({
      apiKey: KEY,
      cluster: "mainnet",
      fetchImpl: api.impl,
      now: () => time,
    });
    const named = () =>
      Object.fromEntries(
        [...source.trends([A, B])].map(([mint, trend]) => [nameOf(mint), trend])
      );
    expect(named()).toEqual({});
    await until(() => waiting.length === 1);
    expect(api.asked()).toEqual(["day A"]);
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
    expect(api.asked()).toEqual(["day A", "line A", "day B", "line B"]);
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
    expect(w.api.asked()).toEqual(["day A", "line A", "day B", "line B"]);
    // Once it has ended, the next answer that finds a figure due starts the next.
    w.source.trends([A, B]);
    expect(w.passes).toHaveLength(0);
    w.state.time += TRENDS_DAY_REFRESH_MS;
    w.source.trends([A, B]);
    expect(w.passes).toHaveLength(1);
  });

  test("a pass asks for each figure once at the most, even where the clock makes it look due again", async () => {
    // A clock that goes back a second with each request: what was just
    // asked for looks as if it had been asked for later than now.
    const w = world();
    w.api.state.answer = (call) => {
      w.state.time -= 1_000;
      return call.kind === "day" ? dayAnswer(call.mint) : lineAnswer();
    };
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
    // 8 hours on, the same 42 candles' 2 oldest are older than 7 days.
    const later = { ...DAY, spark7d: LINE.slice(2) };
    expect(w.trends(A, B)).toEqual({ A: later, B: later });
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

  test("where GeckoTerminal has neither 24-hour figure for a token, they are asked for again 5 minutes later; once it has one, every hour", async () => {
    expect(TRENDS_DAY_EMPTY_REFRESH_MS).toBe(300_000);
    const w = world();
    let seen = false;
    // A token launched a moment ago: GeckoTerminal hasn't seen its pool yet.
    w.api.state.answer = (call) =>
      call.kind === "line"
        ? json({ errors: [{ status: "404", title: "Not Found" }] }, 404)
        : seen
          ? dayAnswer(call.mint)
          : noneAnswer();
    expect(await w.pass(A)).toEqual(["day A", "line A"]);
    expect(w.trends(A)).toEqual({});
    w.state.time = START + TRENDS_DAY_EMPTY_REFRESH_MS - 1;
    expect(await w.pass(A)).toEqual([]);
    w.state.time = START + TRENDS_DAY_EMPTY_REFRESH_MS;
    expect(await w.pass(A)).toEqual(["day A"]);
    seen = true;
    w.state.time = START + 2 * TRENDS_DAY_EMPTY_REFRESH_MS;
    expect(await w.pass(A)).toEqual(["day A"]);
    expect(w.trends(A)).toEqual({ A: { ...DAY, spark7d: null } });
    // Seen now: every hour, as any other.
    w.state.time = START + 2 * TRENDS_DAY_EMPTY_REFRESH_MS + HOUR - 1;
    expect(await w.pass(A)).toEqual([]);
    w.state.time += 1;
    expect(await w.pass(A)).toEqual(["day A"]);
    // The line not found is the token's: every 4 hours, as before.
    expect(errors).toEqual(["[market] trends: http_404"]);
  });

  test("one 24-hour figure is enough for the hour, and a bad answer after one with neither waits the hour", async () => {
    // A volume without a change.
    const w = world();
    w.api.state.answer = (call) =>
      call.kind === "day" ? dayAnswer(call.mint, null, "0") : lineAnswer();
    await w.pass(A);
    expect(w.trends(A)).toEqual({
      A: { change24hPct: null, volume24hUsd: 0, spark7d: LINE },
    });
    w.state.time = START + HOUR - 1;
    expect(await w.pass(A)).toEqual([]);

    // Neither, then a bad answer: the hour from that one.
    const v = world();
    let bad = false;
    v.api.state.answer = (call) =>
      call.kind === "line"
        ? lineAnswer()
        : bad
          ? json({ data: null })
          : noneAnswer();
    await v.pass(A);
    v.state.time = START + TRENDS_DAY_EMPTY_REFRESH_MS;
    bad = true;
    expect(await v.pass(A)).toEqual(["day A"]);
    v.state.time = START + 2 * TRENDS_DAY_EMPTY_REFRESH_MS;
    expect(await v.pass(A)).toEqual([]);
    v.state.time = START + TRENDS_DAY_EMPTY_REFRESH_MS + HOUR;
    expect(await v.pass(A)).toEqual(["day A"]);
    expect(errors).toEqual([
      "[market] trends: bad_answer",
      "[market] trends: bad_answer",
    ]);
  });
});

describe("in a token's first hour", () => {
  test("the 24-hour figures are asked for every minute, then every hour; the line every 4 hours all along", async () => {
    expect(TRENDS_NEW_TOKEN_MS).toBe(3_600_000);
    expect(TRENDS_NEW_DAY_REFRESH_MS).toBe(60_000);
    const w = world();
    const launch = START - 10_000;
    expect(await w.launched(A, launch)).toEqual(["day A", "line A"]);
    for (let minute = 1; minute < 60; minute++) {
      w.state.time = START + minute * MINUTE - 1;
      expect(await w.launched(A, launch)).toEqual([]);
      w.state.time += 1;
      expect(await w.launched(A, launch)).toEqual(["day A"]);
    }
    // An hour after the launch: an hour from when they were last asked for.
    const last = START + 59 * MINUTE;
    w.state.time = last + HOUR - 1;
    expect(await w.launched(A, launch)).toEqual([]);
    w.state.time += 1;
    expect(await w.launched(A, launch)).toEqual(["day A"]);
    expect(errors).toEqual([]);
  });

  test("where GeckoTerminal has neither yet, 15 seconds later; from the second hour on, 5 minutes", async () => {
    expect(TRENDS_NEW_DAY_EMPTY_REFRESH_MS).toBe(15_000);
    const w = world();
    let listed = false;
    w.api.state.answer = (call) =>
      call.kind === "line"
        ? lineAnswer([])
        : listed
          ? dayAnswer(call.mint)
          : noneAnswer();
    expect(await w.launched(A, START)).toEqual(["day A", "line A"]);
    w.state.time = START + 14_999;
    expect(await w.launched(A, START)).toEqual([]);
    w.state.time = START + 15_000;
    expect(await w.launched(A, START)).toEqual(["day A"]);
    expect(w.source.trends([A]).size).toBe(0);
    listed = true;
    w.state.time = START + 30_000;
    expect(await w.launched(A, START)).toEqual(["day A"]);
    expect(w.trends(A)).toEqual({ A: { ...DAY, spark7d: null } });
    // Never listed: 5 minutes between the requests once the hour is over.
    const v = world();
    v.api.state.answer = (call) =>
      call.kind === "line" ? lineAnswer([]) : noneAnswer();
    await v.launched(A, START - HOUR);
    v.state.time = START + TRENDS_DAY_EMPTY_REFRESH_MS - 1;
    expect(await v.launched(A, START - HOUR)).toEqual([]);
    v.state.time += 1;
    expect(await v.launched(A, START - HOUR)).toEqual(["day A"]);
  });

  test("a launch a little later than this server's clock is a new token's; one from far off, or none that is a time, isn't", async () => {
    // The chain's clock a few seconds ahead.
    const ahead = world();
    await ahead.launched(A, START + 5_000);
    ahead.state.time = START + MINUTE;
    expect(await ahead.launched(A, START + 5_000)).toEqual(["day A"]);
    for (const launch of [START + 30 * 24 * HOUR, -1, NaN, Infinity]) {
      const w = world();
      await w.launched(A, launch);
      w.state.time = START + MINUTE;
      expect(await w.launched(A, launch)).toEqual([]);
    }
  });

  test("each token goes by its own launch, and one whose launch isn't said counts as an old one", async () => {
    const w = world();
    const launches = new Map([[A, START / 1000]]);
    w.source.trends([A, B], launches);
    await w.run();
    w.state.time = START + MINUTE;
    const before = w.api.calls.length;
    w.source.trends([A, B], launches);
    await w.run();
    expect(w.api.asked().slice(before)).toEqual(["day A"]);
    // Asked without any launch: A too is asked for every hour.
    w.state.time = START + 2 * MINUTE;
    expect(await w.pass(A, B)).toEqual([]);
  });
});

describe("when CoinGecko fails", () => {
  test("a 429 stops the pass; the next starts a minute later and picks up the rest", async () => {
    expect(TRENDS_RETRY_MS).toBe(60_000);
    const w = world();
    let refuse = true;
    w.api.state.answer = (call) =>
      call.kind === "line" && refuse
        ? json(
            {
              status: {
                error_code: 429,
                error_message: "You've exceeded the Rate Limit.",
              },
            },
            429
          )
        : call.kind === "day"
          ? dayAnswer(call.mint)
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

  test("every failure of CoinGecko or of the way there stops the pass, logged as a code", async () => {
    const stoppers: Array<[() => Response | Promise<Response>, string]> = [
      [() => json({}, 429), "http_429"],
      [
        () =>
          json(
            { status: { error_code: 10002, error_message: "API Key Missing" } },
            401
          ),
        "http_401",
      ],
      [
        () =>
          new Response("<html>Access denied | 1020</html>", { status: 403 }),
        "http_403",
      ],
      [() => json({}, 408), "http_408"],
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
      w.api.state.answer = answer;
      expect(await w.pass(A, B)).toEqual(["day A"]);
      expect(errors).toEqual([`[market] trends: ${code}`]);
      expect(w.trends(A, B)).toEqual({});
    }
  });

  test("a token's bad answer doesn't stop the pass: that figure is asked for again when its interval comes round", async () => {
    const w = world();
    w.api.state.answer = (call) =>
      call.mint === A
        ? call.kind === "day"
          ? json(
              {
                status: {
                  error_code: 10014,
                  error_message: "Invalid query parameter",
                },
              },
              400
            )
          : json({ data: null })
        : call.kind === "day"
          ? dayAnswer(call.mint)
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
    for (const status of [400, 404, 422]) {
      errors.length = 0;
      const w = world();
      w.api.state.answer = (call) =>
        call.mint === A
          ? call.kind === "day"
            ? json(
                {
                  data: {
                    attributes: {
                      h24_price_change_percentage: { [A]: "-1.068" },
                      h24_volume_usd: { [A]: "6907567.98" },
                    },
                  },
                },
                status
              )
            : json({ errors: [{ status: String(status) }] }, status)
          : call.kind === "day"
            ? dayAnswer(call.mint)
            : lineAnswer();
      expect(await w.pass(A, B)).toEqual([
        "day A",
        "line A",
        "day B",
        "line B",
      ]);
      expect(errors).toEqual([`[market] trends: http_${status}`]);
      expect(w.trends(A, B)).toEqual({ B: FULL });
    }
  });

  test("each failure is logged once a pass, however many tokens it hits", async () => {
    const w = world();
    w.api.state.answer = () =>
      new Response("<html>oops</html>", { status: 200 });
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
    w.api.state.answer = (call) => {
      if (call.mint === A && call.kind === "line")
        throw new DOMException("The operation timed out.", "TimeoutError");
      return call.kind === "day" ? dayAnswer(call.mint) : lineAnswer();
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

  test("a pass that throws all the same ends, logged as a code; the next starts a minute later", async () => {
    const w = world();
    let broken = true;
    w.api.state.answer = (call) => {
      if (!broken)
        return call.kind === "day" ? dayAnswer(call.mint) : lineAnswer();
      // An answer whose body throws once its figures are read: no real one
      // does. (It isn't a promise: `then` is the one thing it answers.)
      return {
        ok: true,
        status: 200,
        json: async () =>
          new Proxy(
            {},
            {
              get(_target, property) {
                if (property === "then") return undefined;
                throw new Error(`the body: ${KEY}`);
              },
            }
          ),
      } as unknown as Response;
    };
    expect(await w.pass(A)).toEqual(["day A"]);
    expect(errors).toEqual(["[market] trends: failed"]);
    broken = false;
    w.state.time += TRENDS_RETRY_MS - 1;
    expect(await w.pass(A)).toEqual([]);
    w.state.time += 1;
    expect(await w.pass(A)).toEqual(["day A", "line A"]);
    expect(w.trends(A)).toEqual({ A: FULL });
  });

  test("a pass that can't be started is logged, and the next answer tries again", async () => {
    const api = coingecko();
    let refuse = true;
    const source = createMarketTrends({
      apiKey: KEY,
      cluster: "mainnet",
      fetchImpl: api.impl,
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
    expect(api.calls).toHaveLength(2);
  });
});

describe("how long figures are served", () => {
  test("after failed refreshes: the 24-hour figures until they are 3 hours old, the line until it is 12 hours old", async () => {
    expect(TRENDS_DAY_STALE_MS).toBe(3 * HOUR);
    expect(TRENDS_LINE_STALE_MS).toBe(12 * HOUR);
    const w = world();
    await w.pass(A);
    // From now on CoinGecko fails every time.
    w.api.state.answer = () => json({}, 503);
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
    w.api.state.answer = (call) =>
      call.kind === "day" ? dayAnswer(call.mint, "12.5", "1000") : lineAnswer();
    w.state.time = START + HOUR;
    await w.pass(A);
    const later = { change24hPct: 12.5, volume24hUsd: 1_000, spark7d: LINE };
    expect(w.trends(A)).toEqual({ A: later });
    w.api.state.answer = () => json({ data: null, message: KEY });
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
    expect(w.api.asked()).toEqual(["day A", "line A", "day A", "line A"]);
    expect(w.trends(A)).toEqual({ A: FULL });
  });
});

describe("what isn't a figure is none", () => {
  /** What one 24-hour answer gives token A, its line being good. */
  async function day(answer: (mint: string) => Response) {
    const w = world();
    w.api.state.answer = (call) =>
      call.kind === "day" ? answer(call.mint) : lineAnswer();
    await w.pass(A);
    return w.trends(A).A;
  }

  test("a change is a finite number, a volume one from 0, either in a decimal string; whatever else is null", async () => {
    expect(await day((m) => dayAnswer(m, "0", "0"))).toEqual({
      change24hPct: 0,
      volume24hUsd: 0,
      spark7d: LINE,
    });
    expect(await day((m) => dayAnswer(m, "1250.5", "3"))).toEqual({
      change24hPct: 1_250.5,
      volume24hUsd: 3,
      spark7d: LINE,
    });
    // GeckoTerminal's long decimals, and the way JavaScript writes small ones.
    expect(
      await day((m) => dayAnswer(m, "-0.16265746218340701", "96.9717269024"))
    ).toEqual({
      change24hPct: -0.16265746218340701,
      volume24hUsd: 96.9717269024,
      spark7d: LINE,
    });
    expect(await day((m) => dayAnswer(m, "1.5e-7", "2E+3"))).toEqual({
      change24hPct: 1.5e-7,
      volume24hUsd: 2_000,
      spark7d: LINE,
    });
    // Numbers as numbers are taken too.
    expect(await day((m) => dayAnswer(m, -1.068, 6_907_567.98))).toEqual(FULL);
    const nulls: Array<[unknown, unknown]> = [
      ["", ""],
      [" -1.068", "6907567.98 "],
      ["0x10", "1_000"],
      ["NaN", "Infinity"],
      ["1e999", "1e999"],
      ["--1", "1."],
      ["+1", ".5"],
      [null, null],
      [true, "-0.01"],
      [["1"], { usd: "5" }],
      [{}, "-6907567.98"],
    ];
    for (const [change, volume] of nulls)
      expect(await day((m) => dayAnswer(m, change, volume))).toEqual({
        change24hPct: null,
        volume24hUsd: null,
        spark7d: LINE,
      });
    // Too large to be a number: JSON reads it as Infinity.
    expect(
      await day(
        (m) =>
          new Response(
            `{"data":{"attributes":{"h24_price_change_percentage":{"${m}":1e999},"h24_volume_usd":{"${m}":-1e999}}}}`
          )
      )
    ).toEqual({ change24hPct: null, volume24hUsd: null, spark7d: LINE });
    // Without the lists at all, or with lists that name other tokens alone.
    expect(await day(() => json({ data: { attributes: {} } }))).toEqual({
      change24hPct: null,
      volume24hUsd: null,
      spark7d: LINE,
    });
    expect(
      await day(() =>
        json({
          data: {
            attributes: {
              h24_price_change_percentage: { [B]: "5" },
              h24_volume_usd: [A, "5"],
            },
          },
        })
      )
    ).toEqual({ change24hPct: null, volume24hUsd: null, spark7d: LINE });
    expect(await day((m) => dayAnswer(m, "-1.068", "lots"))).toEqual({
      change24hPct: -1.068,
      volume24hUsd: null,
      spark7d: LINE,
    });
    expect(errors).toEqual([]);
  });

  test("anything but data with its attributes is a bad answer: no figures from it", async () => {
    const attributes = {
      h24_price_change_percentage: { [A]: "-1.068" },
      h24_volume_usd: { [A]: "6907567.98" },
    };
    const bad: unknown[] = [
      { data: { attributes: null } },
      { data: { attributes: [attributes] } },
      { data: {} },
      { data: null },
      { data: [{ attributes }] },
      { attributes },
      { status: { error_code: 10002, error_message: "API Key Missing" } },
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

  /** What one 7-day answer gives token A, its 24-hour figures being good. */
  async function line(answer: () => Response) {
    const w = world();
    w.api.state.answer = (call) =>
      call.kind === "line" ? answer() : dayAnswer(call.mint);
    await w.pass(A);
    return w.trends(A).A?.spark7d;
  }

  test("the line: the closes above 0 with their times, in order of time, one per time, the newest 42", async () => {
    expect(SPARK_7D_POINTS).toBe(42);
    // The closes, not the opens, oldest first as the candles came newest first.
    expect(await line(() => lineAnswer())).toEqual(LINE);
    // More than 42 within the 7 days (3 hours apart): the newest 42,
    // whatever order they came in.
    const many = closes(50).map((close, i) => [
      1_794_657_600 - (49 - i) * 10_800,
      0.2,
      close,
      close,
      close,
      1,
    ]);
    expect(await line(() => lineAnswer(many))).toEqual(closes(50).slice(-42));
    expect(await line(() => lineAnswer([...many].reverse()))).toEqual(
      closes(50).slice(-42)
    );
    // A time given twice is one point.
    const four = candles(4).reverse();
    expect(
      await line(() =>
        lineAnswer([
          four[0],
          four[1],
          [four[1][0], 1, 1, 1, 9, 1],
          four[2],
          four[3],
        ])
      )
    ).toEqual(closes(4));
    // Candles that aren't candles are left out.
    const [p, q, r] = candles(3).reverse();
    const broken = [
      [p[0], 1, 1, 1, 0, 1],
      [p[0], 1, 1, 1, -0.25, 1],
      [p[0], 1, 1, 1, "0.25", 1],
      [p[0], 1, 1, 1, null, 1],
      [p[0], 1, 1, 1],
      [p[0]],
      [],
      [Number(q[0]) + 0.5, 1, 1, 1, q[4], 1],
      [String(q[0]), 1, 1, 1, q[4], 1],
      [-14_400, 1, 1, 1, q[4], 1],
      [0, 1, 1, 1, q[4], 1],
      { time: q[0], close: q[4] },
      null,
      "candle",
      q[4],
    ];
    expect(await line(() => lineAnswer([...broken, q, r]))).toEqual([
      q[4],
      r[4],
    ]);
    // Too large to be a number: JSON reads it as Infinity.
    const t = 1_794_657_600;
    expect(
      await line(
        () =>
          new Response(
            `{"data":{"attributes":{"ohlcv_list":[[${t},1,1,1,1e999,1],[${t - 14_400},1,1,1,0.5,1],[${t - 28_800},1,1,1,0.6,1]]}}}`
          )
      )
    ).toEqual([0.6, 0.5]);
    expect(errors).toEqual([]);
  });

  test("the line is the last 7 days': candles older than that are left out", async () => {
    expect(SPARK_7D_SECONDS).toBe(604_800);
    const now = START / 1000;
    // A token last traded 9 days ago: all its 42 candles are older.
    expect(
      await line(() => lineAnswer(candles(42, now - 9 * 86_400)))
    ).toBeNull();
    // One last traded 5 days ago: its candles of the 2 days before that.
    const older = candles(42, now - 5 * 86_400);
    const within = older
      .filter((candle) => Number(candle[0]) >= now - SPARK_7D_SECONDS)
      .map((candle) => candle[4])
      .reverse();
    expect(within).toHaveLength(13);
    expect(await line(() => lineAnswer(older))).toEqual(within);
    // A candle that began 7 days ago to the second is in; one a second
    // earlier isn't.
    expect(
      await line(() =>
        lineAnswer([
          [now - 3_600, 1, 1, 1, 0.6, 1],
          [now - SPARK_7D_SECONDS, 1, 1, 1, 0.5, 1],
          [now - SPARK_7D_SECONDS - 1, 1, 1, 1, 0.4, 1],
        ])
      )
    ).toEqual([0.5, 0.6]);
    expect(errors).toEqual([]);
  });

  test("fewer than 2 good points are no line, and answered as such", async () => {
    for (const list of [[], candles(1), [[1_794_657_600, 1, 1, 1, 0, 1]]])
      expect(await line(() => lineAnswer(list))).toBeNull();
    expect(errors).toEqual([]);
  });

  test("a line answer without its list of candles is a bad answer", async () => {
    for (const body of [
      { data: { attributes: { ohlcv_list: null } } },
      { data: { attributes: { ohlcv_list: {} } } },
      { data: { attributes: {} } },
      { data: {} },
      { data: { ohlcv_list: candles(42) } },
      { attributes: { ohlcv_list: candles(42) } },
      { errors: [{ status: "404", title: "Not Found" }] },
      candles(42),
    ]) {
      errors.length = 0;
      expect(await line(() => json(body))).toBeNull();
      expect(errors).toEqual(["[market] trends: bad_answer"]);
    }
  });

  test("a token with no figure at all has no trend; one with some has those, and null for the rest", async () => {
    const w = world();
    w.api.state.answer = (call) => {
      if (call.kind === "day")
        return call.mint === A
          ? dayAnswer(call.mint)
          : dayAnswer(call.mint, null, null);
      return call.mint === B ? lineAnswer() : lineAnswer(candles(1));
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
    expect(w.api.asked().slice(4)).toEqual(["day B", "line B"]);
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

describe("the key", () => {
  test("never appears in a log line, a figure or an address", async () => {
    const leaks: Array<() => Response | Promise<Response>> = [
      () => {
        throw new TypeError(`fetch failed: header x-cg-pro-api-key: ${KEY}`);
      },
      () =>
        Promise.reject(new Error(`request to CoinGecko with ${KEY} failed`)),
      () => {
        throw new DOMException(`timed out (${KEY})`, "TimeoutError");
      },
      () =>
        json(
          {
            status: {
              error_code: 10010,
              error_message: `Invalid API Key ${KEY}`,
            },
          },
          401
        ),
      () => json({ status: { error_message: `Invalid API Key ${KEY}` } }),
      () => new Response(`<html>${KEY}</html>`, { status: 200 }),
      () => new Response(`<html>${KEY}</html>`, { status: 502 }),
    ];
    const seen: unknown[] = [];
    for (const leak of leaks) {
      const w = world();
      w.api.state.answer = leak;
      await w.pass(A);
      seen.push(w.trends(A));
      for (const call of w.api.calls) expect(call.url).not.toContain(KEY);
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).not.toContain(KEY);
    expect(JSON.stringify(seen)).not.toContain(KEY);
  });

  test("a good answer that repeats it gives its figures and nothing else", async () => {
    const w = world();
    w.api.state.answer = (call) =>
      call.kind === "day"
        ? json({
            apiKey: KEY,
            data: {
              id: KEY,
              type: "simple_token_price",
              attributes: {
                token_prices: { [A]: "0.26", key: KEY },
                h24_price_change_percentage: { [A]: "-1.068", key: KEY },
                h24_volume_usd: { [A]: "6907567.98", key: KEY },
                key: KEY,
              },
            },
          })
        : json({
            data: {
              attributes: {
                ohlcv_list: candles(42).map((candle) => [...candle, KEY]),
                key: KEY,
              },
            },
            meta: { key: KEY },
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
      cluster: "mainnet",
      // The real fetch refuses such a header and says why.
      fetchImpl: (async (_url, init) => {
        new Headers(init?.headers);
        return dayAnswer(A);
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
