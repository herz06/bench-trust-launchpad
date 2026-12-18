import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  COINGECKO_HOUR_SLACK_SECONDS,
  COINGECKO_LATE_FOR_MS,
  COINGECKO_SOL_RANGE_URL,
  COINGECKO_SPANS_IN_TURN,
  createCoinGeckoHours,
} from "./coingecko-hours";
import {
  createSolUsdHours,
  SOL_USD_HOURS_EMPTY_MS,
  SOL_USD_HOURS_LATE_MS,
  SOL_USD_HOURS_RETRY_MS,
  SOL_USD_HOURS_SETTLE_MS,
} from "./sol-usd-hours";

/**
 * SOL's price by the hour from CoinGecko, through the server's store of
 * them, with a fake CoinGecko behind `fetch`, a clock that only moves when a
 * test moves it, and passes that run when a test says so: what is asked for,
 * which point is an hour's price, and what becomes of an hour whose price is
 * late. Which hours are asked for and how long they are kept is the store's,
 * whatever its source: sol-usd-hours.test.ts.
 */

/** Stands for CoinGecko's API key: it must never show up anywhere but the requests' header. */
const KEY = "coingecko-secret-test-key";

/** The hour the tests begin in, 2026-12-14 12:00 UTC, in unix seconds. */
const NOW_HOUR = 1_797_249_600;
const H = 3_600;
const MINUTE = 60_000;
/** When the tests begin: half past. */
const START = NOW_HOUR * 1000 + 30 * MINUTE;

/** The hour `n` hours before the tests' hour (−1: the one after it). */
const ago = (n: number) => NOW_HOUR - n * H;
/** How many hours before the tests' hour `hour` is. */
const back = (hour: number) => (NOW_HOUR - hour) / H;

/** SOL's price at a whole hour, as the fake CoinGecko has it: another at each. */
const usdAt = (seconds: number) => 57 + ((seconds / H) % 1_000) / 64;
/** The price of `hour`: SOL's at its end. */
const usdOf = (hour: number) => usdAt(hour + H);

/** CoinGecko's answer with these points, in the shape seen on 2026-12-14. */
const answer = (prices: unknown) =>
  Response.json({ prices, market_caps: [], total_volumes: [] });

type Call = { url: string; init: RequestInit; from: number; to: number };

/** The points CoinGecko has from `from` to `to` (unix seconds): one on each whole hour, in milliseconds. */
const pointsFor = ({ from, to }: Pick<Call, "from" | "to">) => {
  const points: Array<[number, number]> = [];
  for (let at = Math.ceil(from / H) * H; at <= to; at += H)
    points.push([at * 1000, usdAt(at)]);
  return points;
};

/** The store over a fake CoinGecko: its passes wait until the test runs them. */
function world(options: { apiKey?: string } = {}) {
  const calls: Call[] = [];
  const state = {
    time: START,
    answer: (call: Call): Response | Promise<Response> =>
      answer(pointsFor(call)),
  };
  const passes: Array<() => Promise<void>> = [];
  const source = createSolUsdHours({
    source: createCoinGeckoHours({
      apiKey: options.apiKey ?? KEY,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const { searchParams } = new URL(String(input));
        const call: Call = {
          url: String(input),
          init: init ?? {},
          from: Number(searchParams.get("from")),
          to: Number(searchParams.get("to")),
        };
        calls.push(call);
        return state.answer(call);
      }) as typeof fetch,
    }),
    now: () => state.time,
    inBackground: (pass) => {
      passes.push(pass);
    },
  });
  /** Asks for `hours` and runs the pass that starts: how many requests that took. */
  async function pass(...hours: number[]) {
    const before = calls.length;
    source.prices(hours);
    while (passes.length > 0) await passes.shift()!();
    return calls.length - before;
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
  return { calls, state, source, passes, pass, prices };
}

/** What was written to the error log. */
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

describe("the request to CoinGecko", () => {
  test("SOL's hourly prices in dollars, to the last decimal, from the first hour's end to the last one's, with the key in the header", async () => {
    const w = world();
    // The hour asked for, and the 719 before it.
    expect(await w.pass(ago(3))).toBe(1);
    const [{ url, init }] = w.calls;
    expect(url).toBe(
      `https://pro-api.coingecko.com/api/v3/coins/solana/market_chart/range?vs_currency=usd&from=${ago(721) - 300}&to=${ago(2) + 300}&interval=hourly&precision=full`
    );
    expect(url).toStartWith(`${COINGECKO_SOL_RANGE_URL}?`);
    expect(url).not.toContain(KEY);
    expect(init.headers).toEqual({
      "x-cg-pro-api-key": KEY,
      accept: "application/json",
    });
    expect(w.prices(ago(722), ago(3))).toEqual({
      hours: { 722: usdOf(ago(722)), 3: usdOf(ago(3)) },
      complete: true,
    });
    expect(errors).toEqual([]);
  });

  test("each request's span begins an hour earlier than the last one's, for a day's worth of them; what it brings besides is left out", async () => {
    expect(COINGECKO_SPANS_IN_TURN).toBe(24);
    const calls: string[] = [];
    const source = createCoinGeckoHours({
      apiKey: KEY,
      fetchImpl: (async (input: string | URL | Request) => {
        calls.push(String(input));
        const { searchParams } = new URL(String(input));
        return answer(
          pointsFor({
            from: Number(searchParams.get("from")),
            to: Number(searchParams.get("to")),
          })
        );
      }) as typeof fetch,
    })!;
    for (let n = 0; n < 26; n++)
      expect(await source.ask(ago(3), ago(2))).toEqual(
        new Map([
          [ago(3), usdOf(ago(3))],
          [ago(2), usdOf(ago(2))],
        ])
      );
    expect(
      calls.map((url) => {
        const { searchParams } = new URL(url);
        expect(searchParams.get("to")).toBe(String(ago(1) + 300));
        return (ago(2) - 300 - Number(searchParams.get("from"))) / H;
      })
    ).toEqual([...Array.from({ length: 24 }, (_, n) => n), 0, 1]);
  });

  test("without a key there is no source: no prices, every answer complete, nobody asked", async () => {
    expect(createCoinGeckoHours({ apiKey: "" })).toBeNull();
    const w = world({ apiKey: "" });
    expect(await w.pass(ago(3), ago(0))).toBe(0);
    expect(w.prices(ago(3), ago(0))).toEqual({ hours: {}, complete: true });
    expect(w.source.kept()).toBe(0);
  });
});

describe("which point is an hour's price", () => {
  test("the one at its end: 11:00 to 12:00 has the point of 12:00", async () => {
    const w = world();
    w.state.answer = () =>
      answer([
        [ago(2) * 1000, 56.1],
        [ago(1) * 1000, 56.2],
        [ago(0) * 1000, 56.3],
      ]);
    await w.pass(ago(3), ago(2), ago(1));
    expect(w.prices(ago(3), ago(2), ago(1))).toEqual({
      hours: { 3: 56.1, 2: 56.2, 1: 56.3 },
      complete: true,
    });
  });

  test("the nearest one up to 5 minutes off the hour; a point further off is no hour's price", async () => {
    expect(COINGECKO_HOUR_SLACK_SECONDS).toBe(300);
    const w = world();
    w.state.answer = () =>
      answer([
        // 4's end: two points around it, the nearer one counts.
        [(ago(3) - 200) * 1000, 51],
        [(ago(3) + 4) * 1000, 52],
        [(ago(3) + 290) * 1000, 53],
        // 3's end: 5 minutes before it, the furthest that counts.
        [(ago(2) - 300) * 1000, 54],
        // 2's end: nothing near enough.
        [(ago(1) - 301) * 1000, 55],
        [(ago(1) + 1_800) * 1000, 56],
      ]);
    await w.pass(ago(4), ago(3), ago(2));
    expect(w.prices(ago(4), ago(3), ago(2))).toEqual({
      hours: { 4: 52, 3: 54 },
      complete: true,
    });
  });

  test("what isn't a price, or is of an hour not asked for, is left out", async () => {
    const w = world();
    const ms = (n: number) => ago(n) * 1000;
    w.state.answer = () =>
      new Response(
        `{"prices":[${[
          `[${ms(11)},0]`,
          `[${ms(10)},-57]`,
          `[${ms(9)},"57"]`,
          `[${ms(8)},null]`,
          // Too large to be a number: JSON reads it as Infinity.
          `[${ms(7)},1e999]`,
          // Outside $0.01 to $1,000,000 a SOL.
          `[${ms(6)},0.009]`,
          `[${ms(5)},1000000.5]`,
          `["${ms(4)}",57]`,
          `[null,57]`,
          `[1e999,57]`,
          `[57]`,
          `57`,
          `null`,
          `{"0":${ms(4)},"1":57}`,
          // The bounds themselves are prices.
          `[${ms(2)},0.01]`,
          `[${ms(1)},1000000]`,
          // The current hour's start is 1's end; its own end is yet to come.
          `[${ms(0)},58]`,
          `[${ms(-1)},59]`,
        ].join(",")}]}`
      );
    const asked = Array.from({ length: 12 }, (_, i) => ago(12 - i));
    await w.pass(...asked);
    expect(w.prices(...asked, ago(0))).toEqual({
      hours: { 3: 0.01, 2: 1_000_000, 1: 58 },
      // The current hour isn't over: it comes later.
      complete: false,
    });
    expect(errors).toEqual([]);
  });

  test("an answer without its list of prices is a bad answer: no prices from it", async () => {
    for (const body of [
      { prices: null },
      { prices: {} },
      { market_caps: [] },
      { error: "coin not found" },
      null,
      [[ago(1) * 1000, 57]],
      "57",
    ]) {
      errors.length = 0;
      const w = world();
      w.state.answer = () => Response.json(body);
      await w.pass(ago(5));
      expect(w.prices(ago(5))).toEqual({ hours: {}, complete: true });
      expect(errors).toEqual(["[market] sol-usd-hours: bad_answer"]);
    }
  });
});

describe("an hour whose price is late", () => {
  test("asked for 5 minutes after its end, and again every 5 until it has a price; the answers say meanwhile that it comes later", async () => {
    expect(SOL_USD_HOURS_SETTLE_MS).toBe(300_000);
    expect(SOL_USD_HOURS_LATE_MS).toBe(300_000);
    expect(COINGECKO_LATE_FOR_MS).toBe(3_600_000);
    const w = world();
    await w.pass(ago(1));
    // 13:05: the hour of 12 has no point yet.
    const asked = (NOW_HOUR + H) * 1000 + SOL_USD_HOURS_SETTLE_MS;
    let there = false;
    w.state.answer = (call) =>
      answer(
        pointsFor(call).filter(([ms]) => there || ms < (NOW_HOUR + H) * 1000)
      );
    w.state.time = asked;
    expect(await w.pass(ago(1), ago(0))).toBe(1);
    expect(w.prices(ago(1), ago(0))).toEqual({
      hours: { 1: usdOf(ago(1)) },
      complete: false,
    });
    // However often a page asks: not again before the 5 minutes are over.
    w.state.time = asked + SOL_USD_HOURS_LATE_MS - 1;
    expect(await w.pass(ago(1), ago(0))).toBe(0);
    w.state.time += 1;
    expect(await w.pass(ago(1), ago(0))).toBe(1);
    expect(w.prices(ago(0)).complete).toBe(false);
    there = true;
    w.state.time += SOL_USD_HOURS_LATE_MS;
    expect(await w.pass(ago(1), ago(0))).toBe(1);
    expect(w.prices(ago(1), ago(0))).toEqual({
      hours: { 1: usdOf(ago(1)), 0: usdOf(ago(0)) },
      complete: true,
    });
    expect(errors).toEqual([]);
  });

  test("CoinGecko goes on giving the answer it first gave for a span: asked again for the hour, it is asked for another one, and has it", async () => {
    const w = world();
    await w.pass(ago(1));
    /** What CoinGecko answered first for each span, by the hours it begins and ends in: it answers that again. */
    const kept = new Map<string, Array<[number, number]>>();
    const END = NOW_HOUR + H;
    w.state.answer = (call) => {
      const span = `${Math.floor(call.from / H)} ${Math.floor(call.to / H)}`;
      if (!kept.has(span))
        kept.set(
          span,
          pointsFor(call).filter(
            // The point of 13:00 is there from 13:08 on.
            ([ms]) => ms < END * 1000 || w.state.time >= END * 1000 + 8 * MINUTE
          )
        );
      return answer(kept.get(span));
    };
    w.state.time = END * 1000 + SOL_USD_HOURS_SETTLE_MS;
    expect(await w.pass(ago(0))).toBe(1);
    expect(w.prices(ago(0))).toEqual({ hours: {}, complete: false });
    w.state.time += SOL_USD_HOURS_LATE_MS;
    expect(await w.pass(ago(0))).toBe(1);
    expect(kept.size).toBe(2);
    expect(w.prices(ago(0))).toEqual({
      hours: { 0: usdOf(ago(0)) },
      complete: true,
    });
  });

  test("one that had ended an hour before and still has none has none for an hour, and the answer is complete", async () => {
    const w = world();
    w.state.answer = (call) =>
      answer(pointsFor(call).filter(([ms]) => ms < NOW_HOUR * 1000));
    // A millisecond before 13:00 the hour of 11 may still only be late.
    const at = (NOW_HOUR + H) * 1000;
    w.state.time = at - 1;
    expect(await w.pass(ago(1))).toBe(1);
    expect(w.prices(ago(1))).toEqual({ hours: {}, complete: false });
    // Asked for again: it ended more than an hour ago by then.
    const again = at - 1 + SOL_USD_HOURS_LATE_MS;
    w.state.time = again;
    expect(await w.pass(ago(1))).toBe(1);
    expect(w.prices(ago(1))).toEqual({ hours: {}, complete: true });
    w.state.time = again + SOL_USD_HOURS_EMPTY_MS - 1;
    expect(await w.pass(ago(1))).toBe(0);
    w.state.time += 1;
    expect(await w.pass(ago(1))).toBe(1);
  });
});

describe("when CoinGecko fails", () => {
  test("a failure of its own or of the way there stops the pass, logged as a code; the next starts a minute later", async () => {
    const stoppers: Array<[() => Response | Promise<Response>, string]> = [
      [() => Response.json({}, { status: 429 }), "http_429"],
      [() => Response.json({ error: KEY }, { status: 401 }), "http_401"],
      [() => new Response(KEY, { status: 403 }), "http_403"],
      [() => new Response(KEY, { status: 502 }), "http_502"],
      [
        () => {
          throw new DOMException(`timed out (${KEY})`, "TimeoutError");
        },
        "timeout",
      ],
      [
        () => {
          throw new TypeError(`fetch failed: ${KEY}`);
        },
        "unreachable",
      ],
    ];
    for (const [respond, code] of stoppers) {
      errors.length = 0;
      const w = world();
      w.state.answer = respond;
      // Two spans' worth: the second isn't asked for.
      expect(await w.pass(ago(800), ago(1))).toBe(1);
      expect(errors).toEqual([`[market] sol-usd-hours: ${code}`]);
      expect(w.source.kept()).toBe(0);
      expect(w.prices(ago(800), ago(1))).toEqual({
        hours: {},
        complete: false,
      });
      w.state.answer = (call) => answer(pointsFor(call));
      w.state.time = START + SOL_USD_HOURS_RETRY_MS - 1;
      expect(await w.pass(ago(800), ago(1))).toBe(0);
      w.state.time += 1;
      expect(await w.pass(ago(800), ago(1))).toBe(2);
      expect(w.prices(ago(800), ago(1))).toEqual({
        hours: { 800: usdOf(ago(800)), 1: usdOf(ago(1)) },
        complete: true,
      });
    }
  });

  test("what it says about a span of hours alone doesn't: the others are asked for all the same", async () => {
    const w = world();
    w.state.answer = (call) =>
      call.from < ago(720)
        ? Response.json({ error: "invalid date range" }, { status: 422 })
        : answer(pointsFor(call));
    expect(await w.pass(ago(1), ago(800))).toBe(2);
    expect(errors).toEqual(["[market] sol-usd-hours: http_422"]);
    expect(w.prices(ago(800), ago(1))).toEqual({
      hours: { 1: usdOf(ago(1)) },
      complete: true,
    });
  });
});
