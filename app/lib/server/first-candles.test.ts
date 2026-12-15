import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createFirstCandles,
  FIRST_CANDLE_REFRESH_MS,
  FIRST_CANDLE_UNASKED_WAIT_MS,
  FIRST_CANDLE_WAIT_MS,
} from "./first-candles";
import { addressOf } from "./test-market";

/**
 * Whether GeckoTerminal has a new token's first candle, with a fake
 * CoinGecko behind `fetch`, a clock that only moves when a test moves it,
 * and requests that run when a test says so.
 */

/** Stands for CoinGecko's API key: it must never show up anywhere but the requests' header. */
const KEY = "coingecko-secret-test-key";
/** Two new tokens' pools. */
const POOL = addressOf(2, 7);
const OTHER = addressOf(2, 12);
/** When the tests' tokens launched, in unix seconds: a moment of 2026-12-14. */
const LAUNCH = 1_797_279_600;

/** CoinGecko's answer with these candles, in the shape seen on 2026-12-14. */
const candlesAnswer = (list: unknown) =>
  Response.json({
    data: {
      id: "0b5f7d6e-32c6-4d0a-9a44-0d4a1a0a7b11",
      type: "ohlcv_request_response",
      attributes: { ohlcv_list: list },
    },
    meta: { base: { symbol: "TT7" }, quote: { symbol: "SOL" } },
  });
/** One minute's candle: [time, open, high, low, close, volume]. */
const CANDLE = [LAUNCH, 0.00567, 0.00571, 0.00567, 0.0057, 812.44];
/** Its answer for a pool GeckoTerminal doesn't know (yet). */
const unknownPool = () =>
  Response.json(
    { errors: [{ status: "404", title: "Not Found" }] },
    { status: 404 }
  );

function world(options: { apiKey?: string } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const state = {
    /** The wall clock: a second after the launch to begin with. */
    time: (LAUNCH + 1) * 1000,
    answer: unknownPool as () => Response | Promise<Response>,
  };
  /** The requests set off and not yet sent. */
  const waiting: Array<() => Promise<void>> = [];
  const source = createFirstCandles({
    apiKey: options.apiKey ?? KEY,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} });
      return state.answer();
    }) as typeof fetch,
    now: () => state.time,
    inBackground: (request) => {
      waiting.push(request);
    },
  });
  /** Sends every request set off, and takes its answer in. */
  async function run() {
    while (waiting.length > 0) await waiting.shift()!();
  }
  /** Whether the chart of `pool` is there at `seconds` after the launch; the request that sets off has been answered after it. */
  async function readyAt(seconds: number, pool: string = POOL) {
    state.time = (LAUNCH + seconds) * 1000;
    const ready = source.ready(pool, LAUNCH);
    await run();
    return ready;
  }
  return { calls, state, source, waiting, run, readyAt };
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
      /^\[market\] first-candle: (timeout|unreachable|http_[0-9]{3}|bad_answer|failed|not_started)$/
    );
    expect(line).not.toContain(KEY);
  }
});

describe("a token launched moments ago", () => {
  test("not there while GeckoTerminal doesn't know its pool or has no trade in it; there from the first candle on, and never asked about again", async () => {
    const w = world();
    expect(await w.readyAt(1)).toBe(false);
    // Known, and nobody has traded in it.
    w.state.answer = () => candlesAnswer([]);
    expect(await w.readyAt(11)).toBe(false);
    w.state.answer = () => candlesAnswer([CANDLE]);
    expect(await w.readyAt(21)).toBe(false);
    // That request brought it: the next answer says so.
    expect(await w.readyAt(22)).toBe(true);
    for (let seconds = 23; seconds < 700; seconds += 5)
      expect(await w.readyAt(seconds)).toBe(true);
    expect(w.calls).toHaveLength(3);
    expect(errors).toEqual([]);
  });

  test("the request: the pool's newest one-minute candle, with the key in the header and nowhere in the address", async () => {
    const w = world();
    await w.readyAt(1);
    const [{ url, init }] = w.calls;
    expect(url).toBe(
      `https://pro-api.coingecko.com/api/v3/onchain/networks/solana/pools/${POOL}/ohlcv/minute?aggregate=1&limit=1&currency=usd`
    );
    expect(init.headers).toEqual({
      "x-cg-pro-api-key": KEY,
      accept: "application/json",
    });
    expect(url).not.toContain(KEY);
  });

  test("however many look at its page: one request at a time, every 10 seconds at the most; each pool for itself", async () => {
    expect(FIRST_CANDLE_REFRESH_MS).toBe(10_000);
    const w = world();
    const start = w.state.time;
    for (let i = 0; i < 1_000; i++)
      expect(w.source.ready(POOL, LAUNCH)).toBe(false);
    expect(w.waiting).toHaveLength(1);
    // Half a minute without an answer: still the one request.
    w.state.time = start + 30_000;
    w.source.ready(POOL, LAUNCH);
    expect(w.waiting).toHaveLength(1);
    // Another pool isn't held up by it.
    w.source.ready(OTHER, LAUNCH);
    expect(w.waiting).toHaveLength(2);
    await w.run();
    // Counted from when the last one began.
    w.source.ready(POOL, LAUNCH);
    expect(w.waiting).toHaveLength(1);
    await w.run();
    w.state.time = start + 30_000 + FIRST_CANDLE_REFRESH_MS - 1;
    w.source.ready(POOL, LAUNCH);
    expect(w.waiting).toHaveLength(0);
    w.state.time += 1;
    w.source.ready(POOL, LAUNCH);
    expect(w.waiting).toHaveLength(1);
  });

  test("an answer never waits: the request runs behind it, at once, by itself", async () => {
    let finish!: (response: Response) => void;
    const source = createFirstCandles({
      apiKey: KEY,
      fetchImpl: (() =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        })) as unknown as typeof fetch,
      now: () => (LAUNCH + 1) * 1000,
    });
    expect(source.ready(POOL, LAUNCH)).toBe(false);
    finish(candlesAnswer([CANDLE]));
    for (let i = 0; i < 100 && !source.ready(POOL, LAUNCH); i++)
      await new Promise((resolve) => setImmediate(resolve));
    expect(source.ready(POOL, LAUNCH)).toBe(true);
  });
});

describe("whose candle isn't waited for", () => {
  test("a token launched 10 minutes ago or more: its chart is there, whatever GeckoTerminal said, and nothing is asked", async () => {
    expect(FIRST_CANDLE_WAIT_MS).toBe(600_000);
    const w = world();
    expect(await w.readyAt(599)).toBe(false);
    expect(w.calls).toHaveLength(1);
    expect(await w.readyAt(600)).toBe(true);
    expect(await w.readyAt(86_400)).toBe(true);
    expect(w.calls).toHaveLength(1);
  });

  test("without a key every chart is there, and nobody is asked", async () => {
    const w = world({ apiKey: "" });
    expect(await w.readyAt(1)).toBe(true);
    expect(w.calls).toHaveLength(0);
  });

  test("a launch a little later than this server's clock is waited for; one from far off isn't, and neither is what isn't a time or a pool", async () => {
    const w = world();
    expect(await w.readyAt(-5)).toBe(false);
    expect(w.calls).toHaveLength(1);
    expect(await w.readyAt(-600)).toBe(true);
    w.state.time = LAUNCH * 1000;
    for (const launch of [NaN, Infinity, -1])
      expect(w.source.ready(OTHER, launch)).toBe(true);
    for (const pool of ["", "abc", `${OTHER}/ohlcv`, `${OTHER}?x=1`])
      expect(w.source.ready(pool, LAUNCH)).toBe(true);
    expect(w.waiting).toHaveLength(0);
  });
});

describe("when CoinGecko can't be asked", () => {
  test("the clock decides: there from a minute after the launch on, and not asked about again", async () => {
    expect(FIRST_CANDLE_UNASKED_WAIT_MS).toBe(60_000);
    const failures: Array<[() => Response | Promise<Response>, string]> = [
      [() => Response.json({}, { status: 429 }), "http_429"],
      [() => Response.json({ error: KEY }, { status: 401 }), "http_401"],
      [() => new Response(KEY, { status: 503 }), "http_503"],
      [
        () => {
          throw new TypeError(`fetch failed: ${KEY}`);
        },
        "unreachable",
      ],
      [
        () => {
          throw new DOMException(`timed out: ${KEY}`, "TimeoutError");
        },
        "timeout",
      ],
      [() => new Response("<html>"), "bad_answer"],
      [() => Response.json({ data: null }), "bad_answer"],
      [() => candlesAnswer(null), "bad_answer"],
      [() => candlesAnswer({ 0: CANDLE }), "bad_answer"],
    ];
    for (const [answer, code] of failures) {
      errors.length = 0;
      const w = world();
      w.state.answer = answer;
      for (const seconds of [1, 11, 21, 31, 41, 51, 59])
        expect(await w.readyAt(seconds)).toBe(false);
      // Asked for every 10 seconds until then, and logged once.
      expect(w.calls).toHaveLength(6);
      expect(await w.readyAt(60)).toBe(true);
      expect(await w.readyAt(75)).toBe(true);
      expect(w.calls).toHaveLength(6);
      expect(errors).toEqual([`[market] first-candle: ${code}`]);
    }
  });

  test("a failure and then an answer: what GeckoTerminal says counts again, after a minute too", async () => {
    const w = world();
    w.state.answer = () => Response.json({}, { status: 503 });
    expect(await w.readyAt(30)).toBe(false);
    w.state.answer = unknownPool;
    for (const seconds of [40, 60, 70, 80])
      expect(await w.readyAt(seconds)).toBe(false);
    w.state.answer = () => candlesAnswer([CANDLE]);
    await w.readyAt(90);
    expect(await w.readyAt(91)).toBe(true);
    expect(errors).toEqual(["[market] first-candle: http_503"]);
  });

  test("a request that can't be started is logged, and the next answer 10 seconds on tries again", async () => {
    let refuse = true;
    let time = (LAUNCH + 1) * 1000;
    const started: Array<() => Promise<void>> = [];
    const source = createFirstCandles({
      apiKey: KEY,
      fetchImpl: (async () =>
        candlesAnswer([CANDLE])) as unknown as typeof fetch,
      now: () => time,
      inBackground: (request) => {
        if (refuse) throw new Error("no room");
        started.push(request);
      },
    });
    expect(source.ready(POOL, LAUNCH)).toBe(false);
    expect(errors).toEqual(["[market] first-candle: not_started"]);
    refuse = false;
    time += FIRST_CANDLE_REFRESH_MS;
    source.ready(POOL, LAUNCH);
    await started.shift()!();
    expect(source.ready(POOL, LAUNCH)).toBe(true);
  });

  test("a clock that was set back doesn't hold the requests off", async () => {
    const w = world();
    await w.readyAt(300);
    await w.readyAt(5);
    expect(w.calls).toHaveLength(2);
  });
});
