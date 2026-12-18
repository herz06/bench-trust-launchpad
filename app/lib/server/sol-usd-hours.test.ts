import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createBirdeyeGate, type BirdeyeGate } from "./birdeye-gate";
import {
  BIRDEYE_HISTORY_PRICE_URL,
  BIRDEYE_TIMEOUT_MS,
  createBirdeyeHours,
} from "./birdeye-hours";
import {
  createSolUsdHours,
  SOL_USD_HOURS_EMPTY_MS,
  SOL_USD_HOURS_KEPT,
  SOL_USD_HOURS_PER_REQUEST,
  SOL_USD_HOURS_RETRY_MS,
  SOL_USD_HOURS_SETTLE_MS,
} from "./sol-usd-hours";

/**
 * SOL's price by the hour, the store of them and Birdeye's as its source
 * (birdeye-hours.ts), with a fake Birdeye behind `fetch`, a clock that only
 * moves when a test moves it, and passes that run when a test says so: which
 * hours are asked for and when, what an answer gives, how long it is kept,
 * and what is logged. CoinGecko's as the source is in
 * coingecko-hours.test.ts.
 */

/** Stands for Birdeye's API key: it must never show up anywhere but the requests' header. */
const KEY = "birdeye-secret-test-key";
const SOL = "So11111111111111111111111111111111111111112";

/** The hour the tests begin in, 2026-11-18 12:00 UTC, in unix seconds. */
const NOW_HOUR = 1_795_003_200;
const H = 3_600;
const HOUR_MS = 3_600_000;
const MINUTE = 60_000;
/** When the tests begin: half past. The hour before has been over for half an hour. */
const START = NOW_HOUR * 1000 + 30 * MINUTE;

/** The hour `n` hours before the tests' hour (−1: the one after it). */
const ago = (n: number) => NOW_HOUR - n * H;
/** How many hours before the tests' hour `hour` is. */
const back = (hour: number) => (NOW_HOUR - hour) / H;

/** SOL's price over an hour, as the fake Birdeye has it: another for each hour. */
const usdOf = (hour: number) => 150 + ((hour / H) % 1_000) / 8;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

/** Birdeye's answer with these points, in the shape verified for `type=4H` on 2026-11-14. */
const answer = (items: unknown) =>
  json({
    data: { items, isScaledUiToken: false, multiplier: null },
    success: true,
  });

/** The points Birdeye has from `from` to `to` (unix seconds): one on each whole hour. */
const pointsFor = (from: number, to: number) => {
  const items: Array<{ address: string; unixTime: number; value: number }> = [];
  for (let hour = Math.ceil(from / H) * H; hour <= to; hour += H)
    items.push({ address: SOL, unixTime: hour, value: usdOf(hour) });
  return items;
};

type Call = { url: string; init: RequestInit; from: number; to: number };

/** The hours a request names: from its first to the one its last second is in. */
const hoursIn = (call: Call) => {
  const hours: number[] = [];
  for (let hour = call.from; hour <= call.to; hour += H) hours.push(hour);
  return hours;
};

/** Birdeye, as far as the source asks it: every call is noted and answered by `answer`. */
function birdeye() {
  const calls: Call[] = [];
  const state = {
    answer: (call: Call): Response | Promise<Response> =>
      answer(pointsFor(call.from, call.to)),
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname !== "/defi/history_price")
      throw new Error("Not a request for SOL's hours");
    const call: Call = {
      url: String(input),
      init: init ?? {},
      from: Number(url.searchParams.get("time_from")),
      to: Number(url.searchParams.get("time_to")),
    };
    calls.push(call);
    return state.answer(call);
  }) as typeof fetch;
  /** The spans asked for, in order, in hours before the tests' hour: [the oldest, the newest]. */
  const spans = () =>
    calls.map((call) => [back(call.from), back(call.to - (H - 1))]);
  return { impl, calls, state, spans };
}

/** A gate that runs every request at once. */
const atOnce: BirdeyeGate = { run: (request) => request() };

/**
 * A source over a fake Birdeye and a clock that only moves when a test
 * moves it. Its passes wait until the test runs them.
 */
function world(options: { apiKey?: string; gate?: BirdeyeGate } = {}) {
  const b = birdeye();
  const state = { time: START };
  /** The passes started and not yet run. */
  const passes: Array<() => Promise<void>> = [];
  const source = createSolUsdHours({
    source: createBirdeyeHours({
      apiKey: options.apiKey ?? KEY,
      gate: options.gate ?? atOnce,
      fetchImpl: b.impl,
    }),
    now: () => state.time,
    inBackground: (pass) => {
      passes.push(pass);
    },
  });
  /** Runs every pass started, to its end. */
  async function run() {
    while (passes.length > 0) await passes.shift()!();
  }
  /** Asks for `hours` and runs the pass that starts: the spans asked of Birdeye then. */
  async function pass(...hours: number[]) {
    const before = b.calls.length;
    source.prices(hours);
    await run();
    return b.spans().slice(before);
  }
  /** The answer for `hours`, its prices by how many hours before the tests' hour each is. */
  function prices(...hours: number[]) {
    const answered = source.prices(hours);
    return {
      hours: Object.fromEntries(
        answered.hours.map(({ at, usd }) => [back(at), usd])
      ),
      complete: answered.complete,
    };
  }
  return { b, state, source, passes, run, pass, prices };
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
      /^\[market\] sol-usd-hours: (timeout|unreachable|http_[0-9]{3}|bad_answer|failed|not_started)$/
    );
    expect(line).not.toContain(KEY);
  }
});

describe("the request to Birdeye", () => {
  test("SOL's price every hour over a span of hours, with the key in the header and ten seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const w = world();
      // The hour asked for, and the 719 before it.
      expect(await w.pass(ago(3))).toEqual([[722, 3]]);
      const [{ url, init }] = w.b.calls;
      // To the last second of the span's last hour.
      expect(url).toBe(
        `https://public-api.birdeye.so/defi/history_price?address=So11111111111111111111111111111111111111112&address_type=token&type=1H&time_from=${ago(722)}&time_to=${ago(3) + 3_599}`
      );
      expect(url).toStartWith(`${BIRDEYE_HISTORY_PRICE_URL}?`);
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
      expect(BIRDEYE_TIMEOUT_MS).toBe(10_000);
      expect(timeout.mock.calls).toEqual([[10_000]]);
      expect(w.prices(ago(3))).toEqual({
        hours: { 3: usdOf(ago(3)) },
        complete: true,
      });
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("without a key there are no prices, every answer is complete, and nobody is asked", async () => {
    const w = world({ apiKey: "" });
    for (let i = 0; i < 5; i++) {
      expect(w.source.prices([ago(3), ago(1), ago(0)])).toEqual({
        hours: [],
        complete: true,
      });
      w.state.time += HOUR_MS;
    }
    expect(w.passes).toHaveLength(0);
    expect(w.b.calls).toHaveLength(0);
    expect(w.source.kept()).toBe(0);
    expect(errors).toEqual([]);
  });

  test("what isn't an hour is never asked for and has no price; an hour named twice is asked for once", async () => {
    const w = world();
    const odd = [
      ago(3) + 1,
      ago(3) - 0.5,
      -H,
      0,
      NaN,
      Infinity,
      "x",
      null,
      `${ago(3)}`,
    ] as unknown as number[];
    expect(await w.pass(...odd, ago(3), ago(3))).toEqual([[722, 3]]);
    expect(w.source.prices([...odd, ago(3), ago(3)])).toEqual({
      hours: [{ at: ago(3), usd: usdOf(ago(3)) }],
      complete: true,
    });
    // Not even a list.
    for (const none of ["abc", null, undefined, 42])
      expect(w.source.prices(none as unknown as number[])).toEqual({
        hours: [],
        complete: true,
      });
    expect(w.passes).toHaveLength(0);
  });
});

describe("an answer never waits for Birdeye", () => {
  test("the first answer has nothing, isn't complete and starts a pass; the next has what the pass brought, oldest first", async () => {
    const w = world();
    const first = w.source.prices([ago(2), ago(5)]);
    // Answered from what is kept, at once: not a promise.
    expect(first).not.toBeInstanceOf(Promise);
    expect(first).toEqual({ hours: [], complete: false });
    expect(w.passes).toHaveLength(1);
    expect(w.b.calls).toHaveLength(0);
    await w.run();
    expect(w.b.spans()).toEqual([[721, 2]]);
    expect(w.source.prices([ago(2), ago(5)])).toEqual({
      hours: [
        { at: ago(5), usd: usdOf(ago(5)) },
        { at: ago(2), usd: usdOf(ago(2)) },
      ],
      complete: true,
    });
    // Nothing is missing: no pass, and nobody asked.
    expect(w.passes).toHaveLength(0);
    expect(w.b.calls).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("the pass runs behind the answers, and the answers meanwhile say they aren't complete", async () => {
    // The source's own way of running a pass: at once, waited for by nobody.
    const b = birdeye();
    const waiting: Array<() => void> = [];
    b.state.answer = (call) =>
      new Promise<Response>((resolve) => {
        waiting.push(() => resolve(answer(pointsFor(call.from, call.to))));
      });
    const source = createSolUsdHours({
      source: createBirdeyeHours({
        apiKey: KEY,
        gate: atOnce,
        fetchImpl: b.impl,
      }),
      now: () => START,
    });
    expect(source.prices([ago(2)])).toEqual({ hours: [], complete: false });
    await until(() => waiting.length === 1);
    // Asked again meanwhile: the same, and no second request.
    expect(source.prices([ago(2)])).toEqual({ hours: [], complete: false });
    waiting.shift()!();
    await until(() => source.prices([ago(2)]).complete);
    expect(source.prices([ago(2)])).toEqual({
      hours: [{ at: ago(2), usd: usdOf(ago(2)) }],
      complete: true,
    });
    expect(b.calls).toHaveLength(1);
  });

  test("one pass at a time: answers while one runs start no other; the next answer missing an hour starts the next", async () => {
    const w = world();
    w.source.prices([ago(2)]);
    expect(w.passes).toHaveLength(1);
    // More answers, another hour and hours later: still the one pass.
    w.source.prices([ago(800), ago(2)]);
    w.state.time += 5 * HOUR_MS;
    w.source.prices([ago(2)]);
    expect(w.passes).toHaveLength(1);
    await w.run();
    // It asks for what the answer that started it missed.
    expect(w.b.spans()).toEqual([[721, 2]]);
    w.source.prices([ago(2)]);
    expect(w.passes).toHaveLength(0);
    w.source.prices([ago(800)]);
    expect(w.passes).toHaveLength(1);
    await w.run();
    expect(w.b.spans()).toEqual([
      [721, 2],
      [1_519, 800],
    ]);
  });
});

describe("which hours are asked for, and when", () => {
  test("an hour once it has been over for 5 minutes; until then it has no price, and the answer isn't complete", async () => {
    expect(SOL_USD_HOURS_SETTLE_MS).toBe(300_000);
    const w = world();
    // 12:30: the current hour isn't over, and isn't asked for.
    expect(w.source.prices([ago(0)])).toEqual({ hours: [], complete: false });
    expect(w.passes).toHaveLength(0);
    // The one before has been over for half an hour.
    expect(await w.pass(ago(1), ago(0))).toEqual([[720, 1]]);
    expect(w.prices(ago(1), ago(0))).toEqual({
      hours: { 1: usdOf(ago(1)) },
      complete: false,
    });
    // 13:04:59.999: the hour of 12 is over, not for 5 minutes yet.
    w.state.time = (NOW_HOUR + H) * 1000 + SOL_USD_HOURS_SETTLE_MS - 1;
    expect(await w.pass(ago(1), ago(0))).toEqual([]);
    expect(w.prices(ago(0)).complete).toBe(false);
    // 13:05: it is asked for, alone: the hour before it is kept.
    w.state.time += 1;
    expect(await w.pass(ago(1), ago(0))).toEqual([[0, 0]]);
    expect(w.prices(ago(1), ago(0))).toEqual({
      hours: { 1: usdOf(ago(1)), 0: usdOf(ago(0)) },
      complete: true,
    });
  });

  test("a kept hour is never asked for again, however often and however many ask", async () => {
    const w = world();
    expect(await w.pass(ago(30), ago(2))).toEqual([[721, 2]]);
    // Should Birdeye give other prices now, nothing would change: it isn't asked.
    w.b.state.answer = () => answer([]);
    for (let i = 0; i < 100; i++) {
      w.state.time += 10 * MINUTE;
      expect(w.source.prices([ago(30), ago(2)]).complete).toBe(true);
    }
    expect(w.passes).toHaveLength(0);
    expect(w.b.calls).toHaveLength(1);
    expect(w.prices(ago(30), ago(2)).hours).toEqual({
      30: usdOf(ago(30)),
      2: usdOf(ago(2)),
    });
  });

  test("spans of 30 days at the most, the newest first, each back from the newest hour still missing", async () => {
    expect(SOL_USD_HOURS_PER_REQUEST).toBe(720);
    const w = world();
    const asked = [ago(2_000), ago(1_500), ago(800), ago(100), ago(1)];
    expect(await w.pass(...asked)).toEqual([
      [720, 1],
      [1_519, 800],
      [2_719, 2_000],
    ]);
    for (const call of w.b.calls)
      expect(hoursIn(call)).toHaveLength(SOL_USD_HOURS_PER_REQUEST);
    expect(w.prices(...asked)).toEqual({
      hours: Object.fromEntries(
        [2_000, 1_500, 800, 100, 1].map((n) => [n, usdOf(ago(n))])
      ),
      complete: true,
    });
    // The hours of a span nobody asked for are kept too: a page's older
    // trades come at no request.
    expect(await w.pass(ago(719), ago(1_000), ago(2_500))).toEqual([]);
  });

  test("a span runs over the missing hours around the newest asked for, back first, then on, and never over a kept hour", async () => {
    const w = world();
    expect(await w.pass(ago(800))).toEqual([[1_519, 800]]);
    // Back from 750 to the hour after 800, which is kept; then on, to 720
    // hours in all.
    expect(await w.pass(ago(750))).toEqual([[799, 80]]);
    // Back to the hour after 80, which is kept; then on, to the newest hour
    // that is over.
    expect(await w.pass(ago(10))).toEqual([[79, 1]]);
    // All kept now: nothing is asked for.
    expect(await w.pass(ago(1_519), ago(749), ago(30), ago(1))).toEqual([]);
    // No hour was named twice.
    const named = w.b.calls.flatMap(hoursIn);
    expect(new Set(named).size).toBe(named.length);
  });

  test("hours asked for one by one take a request per 30 days, not one each, whichever end they start from", async () => {
    const oldestFirst = world();
    for (let n = 2_000; n >= 1; n--) await oldestFirst.pass(ago(n));
    expect(oldestFirst.b.spans()).toEqual([
      [2_719, 2_000],
      [1_999, 1_280],
      [1_279, 560],
      [559, 1],
    ]);
    const newestFirst = world();
    for (let n = 1; n <= 2_000; n++) await newestFirst.pass(ago(n));
    expect(newestFirst.b.spans()).toEqual([
      [720, 1],
      [1_440, 721],
      [2_160, 1_441],
    ]);
  });

  test("the year: an older hour has no price, is never asked for and leaves the answer complete; a span stops at the year's first hour", async () => {
    expect(SOL_USD_HOURS_KEPT).toBe(8_760);
    const w = world();
    expect(w.source.prices([ago(9_000), ago(8_761)])).toEqual({
      hours: [],
      complete: true,
    });
    expect(w.passes).toHaveLength(0);
    // The year's first hour is the one 8,760 hours before the current one:
    // back to it, then on.
    expect(await w.pass(ago(8_758))).toEqual([[8_760, 8_041]]);
    expect(w.prices(ago(8_761), ago(8_760), ago(8_758))).toEqual({
      hours: { 8760: usdOf(ago(8_760)), 8758: usdOf(ago(8_758)) },
      complete: true,
    });
  });

  test("an hour that has left the year by the time the pass runs isn't asked for", async () => {
    const w = world();
    w.source.prices([ago(8_760)]);
    expect(w.passes).toHaveLength(1);
    w.state.time += HOUR_MS;
    await w.run();
    expect(w.b.calls).toHaveLength(0);
    expect(w.source.kept()).toBe(0);
  });

  test("never more than a year's hours are kept: they leave as the year moves on", async () => {
    const w = world();
    // Every hour of the year, 30 days a request: 13 requests.
    const asked = Array.from({ length: 13 }, (_, i) => ago(1 + 720 * i));
    expect(await w.pass(...asked)).toHaveLength(13);
    expect(w.source.kept()).toBe(8_760);
    // A day on, the day's oldest hours have left the year.
    w.state.time += 24 * HOUR_MS;
    expect(w.source.kept()).toBe(8_760 - 24);
    expect(w.source.prices([ago(8_760), ago(8_737)])).toEqual({
      hours: [],
      complete: true,
    });
    expect(w.prices(ago(8_736)).hours).toEqual({ 8736: usdOf(ago(8_736)) });
    expect(w.passes).toHaveLength(0);
    // The day's own hours come in, in one span: a year's again.
    expect(await w.pass(ago(-23))).toEqual([[0, -23]]);
    expect(w.source.kept()).toBe(8_760);
  });

  test("hours Birdeye has no price for count too, a year's at the most", async () => {
    const w = world();
    w.b.state.answer = () => answer([]);
    const asked = Array.from({ length: 13 }, (_, i) => ago(1 + 720 * i));
    await w.pass(...asked);
    expect(w.source.kept()).toBe(8_760);
    w.state.time += 24 * HOUR_MS;
    expect(w.source.kept()).toBe(8_760 - 24);
  });
});

describe("when Birdeye fails", () => {
  test("a 429 stops the pass; the next starts a minute later and asks for the rest", async () => {
    expect(SOL_USD_HOURS_RETRY_MS).toBe(60_000);
    const w = world();
    let refuse = true;
    w.b.state.answer = (call) =>
      refuse && back(call.from) > 720
        ? json({ success: false, message: "Too many requests" }, 429)
        : answer(pointsFor(call.from, call.to));
    expect(await w.pass(ago(800), ago(1))).toEqual([
      [720, 1],
      [1_519, 800],
    ]);
    expect(errors).toEqual(["[market] sol-usd-hours: http_429"]);
    expect(w.prices(ago(800), ago(1))).toEqual({
      hours: { 1: usdOf(ago(1)) },
      complete: false,
    });
    // Within the minute no pass starts, however many answers there are.
    w.state.time = START + SOL_USD_HOURS_RETRY_MS - 1;
    for (let i = 0; i < 10; i++) w.source.prices([ago(800), ago(1)]);
    expect(w.passes).toHaveLength(0);
    refuse = false;
    w.state.time = START + SOL_USD_HOURS_RETRY_MS;
    expect(await w.pass(ago(800), ago(1))).toEqual([[1_519, 800]]);
    expect(w.prices(ago(800), ago(1))).toEqual({
      hours: { 800: usdOf(ago(800)), 1: usdOf(ago(1)) },
      complete: true,
    });
  });

  test("every failure of Birdeye or of the way there stops the pass, logged as a code, and nothing is kept of it", async () => {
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
    for (const [respond, code] of stoppers) {
      errors.length = 0;
      const w = world();
      w.b.state.answer = respond;
      expect(await w.pass(ago(800), ago(1))).toEqual([[720, 1]]);
      expect(errors).toEqual([`[market] sol-usd-hours: ${code}`]);
      expect(w.source.kept()).toBe(0);
      expect(w.prices(ago(800), ago(1))).toEqual({
        hours: {},
        complete: false,
      });
    }
  });

  test("a bad answer doesn't stop the pass: its hours have no price for an hour, and an answer naming them is complete meanwhile", async () => {
    expect(SOL_USD_HOURS_EMPTY_MS).toBe(3_600_000);
    const w = world();
    let bad = true;
    w.b.state.answer = (call) =>
      bad && back(call.from) <= 720
        ? json({ success: false })
        : answer(pointsFor(call.from, call.to));
    expect(await w.pass(ago(800), ago(1))).toEqual([
      [720, 1],
      [1_519, 800],
    ]);
    expect(errors).toEqual(["[market] sol-usd-hours: bad_answer"]);
    expect(w.prices(ago(800), ago(1))).toEqual({
      hours: { 800: usdOf(ago(800)) },
      complete: true,
    });
    // Within the hour they aren't asked for again.
    w.state.time = START + SOL_USD_HOURS_EMPTY_MS - 1;
    expect(await w.pass(ago(800), ago(1))).toEqual([]);
    // An hour on, they are.
    bad = false;
    w.state.time = START + SOL_USD_HOURS_EMPTY_MS;
    expect(await w.pass(ago(800), ago(1))).toEqual([[720, 1]]);
    expect(w.prices(ago(800), ago(1))).toEqual({
      hours: { 800: usdOf(ago(800)), 1: usdOf(ago(1)) },
      complete: true,
    });
  });

  test("another status that isn't a success is an answer without prices too, whatever comes with it", async () => {
    for (const status of [400, 403, 404, 422]) {
      errors.length = 0;
      const w = world();
      w.b.state.answer = (call) =>
        json(
          { success: true, data: { items: pointsFor(call.from, call.to) } },
          status
        );
      expect(await w.pass(ago(800), ago(1))).toEqual([
        [720, 1],
        [1_519, 800],
      ]);
      expect(errors).toEqual([`[market] sol-usd-hours: http_${status}`]);
      expect(w.prices(ago(800), ago(1))).toEqual({ hours: {}, complete: true });
      w.state.time += SOL_USD_HOURS_EMPTY_MS - 1;
      expect(await w.pass(ago(800), ago(1))).toEqual([]);
    }
  });

  test("each failure is logged once a pass, however many spans it hits", async () => {
    const w = world();
    w.b.state.answer = () => new Response("<html>oops</html>", { status: 200 });
    expect(await w.pass(ago(2_000), ago(800), ago(1))).toHaveLength(3);
    expect(errors).toEqual(["[market] sol-usd-hours: bad_answer"]);
  });

  test("a gate that fails ends the pass, logged as a code; the next starts a minute later", async () => {
    let broken = true;
    const gate: BirdeyeGate = {
      run: (request) =>
        broken ? Promise.reject(new Error(`gate: ${KEY}`)) : request(),
    };
    const w = world({ gate });
    expect(await w.pass(ago(1))).toEqual([]);
    expect(errors).toEqual(["[market] sol-usd-hours: failed"]);
    broken = false;
    w.state.time += SOL_USD_HOURS_RETRY_MS - 1;
    expect(await w.pass(ago(1))).toEqual([]);
    w.state.time += 1;
    expect(await w.pass(ago(1))).toEqual([[720, 1]]);
  });

  test("a pass that can't be started is logged, and the next answer tries again", async () => {
    const b = birdeye();
    let refuse = true;
    const source = createSolUsdHours({
      source: createBirdeyeHours({
        apiKey: KEY,
        gate: atOnce,
        fetchImpl: b.impl,
      }),
      now: () => START,
      inBackground: (pass) => {
        if (refuse) throw new Error("no room");
        void pass();
      },
    });
    expect(source.prices([ago(1)])).toEqual({ hours: [], complete: false });
    expect(errors).toEqual(["[market] sol-usd-hours: not_started"]);
    refuse = false;
    source.prices([ago(1)]);
    await until(() => source.prices([ago(1)]).complete);
    expect(source.prices([ago(1)]).hours).toEqual([
      { at: ago(1), usd: usdOf(ago(1)) },
    ]);
    expect(b.calls).toHaveLength(1);
  });
});

describe("what Birdeye answers", () => {
  test("a point counts for the hour its time falls in, and an hour's earliest point is its price", async () => {
    const w = world();
    w.b.state.answer = () =>
      answer([
        // Half past: the hour of 4.
        { unixTime: ago(4) + 1_800, value: 151 },
        { unixTime: ago(3) + 600, value: 152.5 },
        // 3's earliest.
        { unixTime: ago(3) + 300, value: 152 },
        { unixTime: ago(2), value: 153 },
        // Later in 2: not its price.
        { unixTime: ago(2) + 3_599, value: 154 },
      ]);
    await w.pass(ago(4), ago(3), ago(2));
    expect(w.prices(ago(4), ago(3), ago(2))).toEqual({
      hours: { 4: 151, 3: 152, 2: 153 },
      complete: true,
    });
  });

  test("what isn't a price is none: its hour has none for an hour", async () => {
    const w = world();
    const items = [
      `{"unixTime":${ago(12)},"value":0}`,
      `{"unixTime":${ago(11)},"value":-150}`,
      `{"unixTime":${ago(10)},"value":"150"}`,
      `{"unixTime":${ago(9)},"value":null}`,
      // Too large to be a number: JSON reads it as Infinity.
      `{"unixTime":${ago(8)},"value":1e999}`,
      // Outside $0.01 to $1,000,000 a SOL.
      `{"unixTime":${ago(7)},"value":0.009}`,
      `{"unixTime":${ago(6)},"value":1000000.5}`,
      `{"unixTime":${ago(5) + 0.5},"value":150}`,
      `{"unixTime":"${ago(5)}","value":150}`,
      `{"unixTime":-3600,"value":150}`,
      `{"unixTime":0,"value":150}`,
      `{"value":150}`,
      `{"unixTime":${ago(4)}}`,
      `null`,
      `"point"`,
      `[${ago(3)},150]`,
      // The bounds themselves are prices.
      `{"unixTime":${ago(2)},"value":0.01}`,
      `{"unixTime":${ago(1)},"value":1000000}`,
    ];
    w.b.state.answer = () =>
      new Response(`{"success":true,"data":{"items":[${items.join(",")}]}}`);
    const asked = Array.from({ length: 12 }, (_, i) => ago(12 - i));
    await w.pass(...asked);
    expect(w.prices(...asked)).toEqual({
      hours: { 2: 0.01, 1: 1_000_000 },
      complete: true,
    });
    expect(errors).toEqual([]);
    // Not asked for again within the hour.
    w.state.time += SOL_USD_HOURS_EMPTY_MS - 1;
    expect(await w.pass(...asked)).toEqual([]);
  });

  test("a point outside the hours asked for is left out: that hour is asked for when it is wanted", async () => {
    const w = world();
    // Two hours more on either side than asked for.
    w.b.state.answer = (call) =>
      answer(pointsFor(call.from - 2 * H, call.to + 2 * H));
    expect(await w.pass(ago(10))).toEqual([[729, 10]]);
    expect(w.source.kept()).toBe(720);
    expect(await w.pass(ago(9))).toEqual([[9, 1]]);
    expect(await w.pass(ago(730))).toEqual([[1_449, 730]]);
  });

  test("an answer without its list of points is a bad answer: no prices from it", async () => {
    for (const body of [
      { success: true, data: { items: null } },
      { success: true, data: { items: {} } },
      { success: true, data: {} },
      { success: true, data: pointsFor(ago(3), ago(1)) },
      { success: false, data: { items: pointsFor(ago(3), ago(1)) } },
      { data: { items: pointsFor(ago(3), ago(1)) } },
      null,
      [],
      "150",
    ]) {
      errors.length = 0;
      const w = world();
      w.b.state.answer = () => json(body);
      await w.pass(ago(1));
      expect(w.prices(ago(1))).toEqual({ hours: {}, complete: true });
      expect(errors).toEqual(["[market] sol-usd-hours: bad_answer"]);
    }
    for (const text of ["<html>Bad gateway</html>", ""]) {
      errors.length = 0;
      const w = world();
      w.b.state.answer = () => new Response(text, { status: 200 });
      await w.pass(ago(1));
      expect(errors).toEqual(["[market] sol-usd-hours: bad_answer"]);
    }
  });

  test("an hour Birdeye has no point in isn't asked for again within the hour; an hour on it is, alone", async () => {
    const w = world();
    const gap = new Set([ago(5)]);
    w.b.state.answer = (call) =>
      answer(
        pointsFor(call.from, call.to).filter(
          (point) => !gap.has(point.unixTime)
        )
      );
    expect(await w.pass(ago(5), ago(3))).toEqual([[722, 3]]);
    expect(w.prices(ago(5), ago(3))).toEqual({
      hours: { 3: usdOf(ago(3)) },
      complete: true,
    });
    w.state.time = START + SOL_USD_HOURS_EMPTY_MS - 1;
    expect(await w.pass(ago(5), ago(3))).toEqual([]);
    gap.clear();
    w.state.time = START + SOL_USD_HOURS_EMPTY_MS;
    // The hours around it are kept: it alone.
    expect(await w.pass(ago(5), ago(3))).toEqual([[5, 5]]);
    expect(w.prices(ago(5), ago(3))).toEqual({
      hours: { 5: usdOf(ago(5)), 3: usdOf(ago(3)) },
      complete: true,
    });
  });

  test("what an answer gives is a copy: changing it changes nothing kept", async () => {
    const w = world();
    await w.pass(ago(2));
    const first = w.source.prices([ago(2)]);
    first.hours[0].usd = 1;
    first.hours.length = 0;
    expect(w.source.prices([ago(2)])).toEqual({
      hours: [{ at: ago(2), usd: usdOf(ago(2)) }],
      complete: true,
    });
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
      return answer(pointsFor(call.from, call.to));
    };
    await w.pass(ago(2_000), ago(800), ago(1));
    expect(state.turns).toBe(3);
    expect(inTurn).toEqual([true, true, true]);
  });

  test("in the server's gate, the hours' requests go one at a time, spaced out (the rate waited there too until it went to CoinGecko on 2026-12-02)", async () => {
    const gate = createBirdeyeGate({ spacingMs: 30 });
    /** Each request's start and end, in milliseconds. */
    const spans: Array<{ what: string; start: number; end: number }> = [];
    const impl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const span = { what: url.pathname, start: performance.now(), end: 0 };
      spans.push(span);
      await new Promise((resolve) => setTimeout(resolve, 5));
      span.end = performance.now();
      return answer(
        pointsFor(
          Number(url.searchParams.get("time_from")),
          Number(url.searchParams.get("time_to"))
        )
      );
    }) as typeof fetch;
    const hours = createSolUsdHours({
      source: createBirdeyeHours({ apiKey: KEY, fetchImpl: impl, gate }),
    });
    const hourNow = Math.floor(Date.now() / HOUR_MS) * H;
    // Two spans of 30 days apart: two requests.
    const asked = [hourNow - 800 * H, hourNow - 2 * H];
    expect(hours.prices(asked).complete).toBe(false);
    await eventually(
      () => spans.length === 2 && spans.every((span) => span.end > 0)
    );
    expect(spans.map((span) => span.what)).toEqual([
      "/defi/history_price",
      "/defi/history_price",
    ]);
    for (let i = 1; i < spans.length; i++) {
      // Never two at once, and a start 30 ms after the last at the least
      // (a timer fires its time or later, give or take a millisecond).
      expect(spans[i].start).toBeGreaterThanOrEqual(spans[i - 1].end);
      expect(spans[i].start - spans[i - 1].start).toBeGreaterThanOrEqual(29);
    }
    // The pass keeps what its last request brought once that has ended.
    await eventually(() => hours.prices(asked).complete);
  });
});

describe("the key", () => {
  test("never appears in a log line, a price or an address", async () => {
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
      await w.pass(ago(1));
      seen.push(w.source.prices([ago(1)]));
      for (const call of w.b.calls) expect(call.url).not.toContain(KEY);
    }
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).not.toContain(KEY);
    expect(JSON.stringify(seen)).not.toContain(KEY);
  });

  test("a good answer that repeats it gives its prices and nothing else", async () => {
    const w = world();
    w.b.state.answer = (call) =>
      json({
        success: true,
        apiKey: KEY,
        data: {
          items: pointsFor(call.from, call.to).map((point) => ({
            ...point,
            key: KEY,
          })),
          key: KEY,
        },
      });
    await w.pass(ago(2));
    const got = w.source.prices([ago(2)]);
    expect(got).toEqual({
      hours: [{ at: ago(2), usd: usdOf(ago(2)) }],
      complete: true,
    });
    expect(Object.keys(got.hours[0]).sort()).toEqual(["at", "usd"]);
    expect(JSON.stringify(got)).not.toContain(KEY);
  });

  test("a key that can't be a header value is not repeated either", async () => {
    const broken = `${KEY}\nx-injected: 1`;
    const passes: Array<() => Promise<void>> = [];
    const source = createSolUsdHours({
      source: createBirdeyeHours({
        apiKey: broken,
        gate: atOnce,
        // The real fetch refuses such a header and says why.
        fetchImpl: (async (_url, init) => {
          new Headers(init?.headers);
          return answer([]);
        }) as typeof fetch,
      }),
      now: () => START,
      inBackground: (pass) => {
        passes.push(pass);
      },
    });
    source.prices([ago(1)]);
    await passes.shift()!();
    expect(errors).toEqual(["[market] sol-usd-hours: unreachable"]);
  });
});

describe("a clock that moves oddly", () => {
  test("a pass asks for each hour once at the most, even where the clock makes it look missing again", async () => {
    // A clock that goes back a second after each request: hours just
    // answered without a price look answered "later" than now.
    const clock: { state?: { time: number } } = {};
    let turns = 0;
    const gate: BirdeyeGate = {
      async run(request) {
        // A pass that asks again and again ends here, rather than never.
        if (++turns > 10) throw new Error("asked in a loop");
        const answered = await request();
        clock.state!.time -= 1_000;
        return answered;
      },
    };
    const w = world({ gate });
    clock.state = w.state;
    w.b.state.answer = () => answer([]);
    expect(await w.pass(ago(800), ago(1))).toEqual([
      [720, 1],
      [1_519, 800],
    ]);
    expect(errors).toEqual([]);
  });

  test("a clock that was set back doesn't hold the passes off", async () => {
    const w = world();
    w.b.state.answer = () => json({}, 429);
    expect(await w.pass(ago(1))).toEqual([[720, 1]]);
    // A minute back: the pass that stopped "later" than now doesn't count.
    w.state.time -= MINUTE + 1;
    w.b.state.answer = (call) => answer(pointsFor(call.from, call.to));
    expect(await w.pass(ago(1))).toEqual([[720, 1]]);
    expect(w.prices(ago(1)).hours).toEqual({ 1: usdOf(ago(1)) });
  });
});
