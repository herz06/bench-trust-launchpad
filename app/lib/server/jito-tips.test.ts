import { describe, expect, test } from "bun:test";
import {
  DEFAULT_TIP_LAMPORTS,
  MAX_TIP_LAMPORTS,
  TRADE_MAX_TIP_LAMPORTS,
} from "../jito/tip";
import {
  createJitoTipsCache,
  JITO_TIP_FLOOR_URL,
  JITO_TIP_REFRESH_MS,
  JITO_TIP_STALE_MS,
  parseTipFloor,
  pullTipLamports,
  readJitoTipFigures,
  TRADE_TIP_LOW_LAMPORTS,
  TRADE_TIP_WITHOUT_FIGURES,
  tradeTipBand,
} from "./jito-tips";

/** Jito's answer as read on 2026-11-19 at 15:47 UTC (the figures are SOL). */
const ANSWER = [
  {
    time: "2026-11-19T15:47:32+00:00",
    landed_tips_25th_percentile: 2.006e-6,
    landed_tips_50th_percentile: 8.006000000000001e-6,
    landed_tips_75th_percentile: 0.00001,
    landed_tips_95th_percentile: 0.00009025039999999986,
    landed_tips_99th_percentile: 0.00099498996,
    ema_landed_tips_50th_percentile: 7.76e-6,
  },
];
const FIGURES = { p75: 10_000n, p95: 90_250n, p99: 994_990n };

/** A fetch that answers `body` (or throws `error`), and counts what it was asked. */
function jito(answer: { body?: unknown; status?: number; error?: Error }) {
  const asked: string[] = [];
  return {
    asked,
    fetch: (async (input: string | URL | Request) => {
      asked.push(String(input));
      if (answer.error) throw answer.error;
      return new Response(JSON.stringify(answer.body ?? ANSWER), {
        status: answer.status ?? 200,
      });
    }) as typeof fetch,
  };
}

describe("Jito's figures, as Bench's server reads them", () => {
  test("the percentiles, in lamports", () => {
    expect(parseTipFloor(ANSWER)).toEqual(FIGURES);
  });

  test("an answer that isn't Jito's numbers is no figures", () => {
    for (const body of [
      null,
      {},
      [],
      [{}],
      [{ ...ANSWER[0], landed_tips_95th_percentile: "0.00009" }],
      [{ ...ANSWER[0], landed_tips_99th_percentile: -1 }],
      [{ ...ANSWER[0], landed_tips_75th_percentile: Infinity }],
    ])
      expect(parseTipFloor(body)).toBeNull();
  });

  test("read at most once a minute, from Jito's public figures", async () => {
    const cache = createJitoTipsCache();
    const endpoint = jito({});
    let now = 1_000_000;
    const read = () =>
      readJitoTipFigures({ fetch: endpoint.fetch, now: () => now, cache });
    expect(await read()).toEqual(FIGURES);
    now += JITO_TIP_REFRESH_MS - 1;
    expect(await read()).toEqual(FIGURES);
    expect(endpoint.asked).toEqual([JITO_TIP_FLOOR_URL]);
    now += 1;
    await read();
    expect(endpoint.asked).toHaveLength(2);
  });

  test("reads asked at once share one request", async () => {
    const cache = createJitoTipsCache();
    const endpoint = jito({});
    const deps = { fetch: endpoint.fetch, now: () => 5, cache };
    const both = await Promise.all([
      readJitoTipFigures(deps),
      readJitoTipFigures(deps),
    ]);
    expect(both).toEqual([FIGURES, FIGURES]);
    expect(endpoint.asked).toHaveLength(1);
  });

  test("a failed read keeps the last good figures for ten minutes, then gives none", async () => {
    const cache = createJitoTipsCache();
    let now = 0;
    expect(
      await readJitoTipFigures({ fetch: jito({}).fetch, now: () => now, cache })
    ).toEqual(FIGURES);
    const down = jito({ error: new Error("unreachable") });
    now += JITO_TIP_REFRESH_MS;
    expect(
      await readJitoTipFigures({ fetch: down.fetch, now: () => now, cache })
    ).toEqual(FIGURES);
    now = JITO_TIP_STALE_MS + 1;
    expect(
      await readJitoTipFigures({ fetch: down.fetch, now: () => now, cache })
    ).toBeNull();
    now += JITO_TIP_REFRESH_MS;
    expect(
      await readJitoTipFigures({
        fetch: jito({ status: 500 }).fetch,
        now: () => now,
        cache,
      })
    ).toBeNull();
  });
});

describe("what a large trade tips", () => {
  test("between the 75th and the 95th percentile", () => {
    expect(tradeTipBand(FIGURES)).toEqual({ low: 10_000n, high: 90_250n });
  });

  test("never below 10,000 lamports nor above the page's limit", () => {
    expect(tradeTipBand({ p75: 2_000n, p95: 5_000n, p99: 9_000n })).toEqual({
      low: TRADE_TIP_LOW_LAMPORTS,
      high: TRADE_TIP_LOW_LAMPORTS,
    });
    expect(
      tradeTipBand({ p75: 400_000n, p95: 9_000_000n, p99: 9_000_000n })
    ).toEqual({ low: 400_000n, high: TRADE_MAX_TIP_LAMPORTS });
    expect(
      tradeTipBand({ p75: 9_000_000n, p95: 9_000_000n, p99: 9_000_000n })
    ).toEqual({ low: TRADE_MAX_TIP_LAMPORTS, high: TRADE_MAX_TIP_LAMPORTS });
  });

  test("100,000 lamports without figures", () => {
    expect(tradeTipBand(null)).toEqual({
      low: TRADE_TIP_WITHOUT_FIGURES,
      high: TRADE_TIP_WITHOUT_FIGURES,
    });
  });
});

describe("what a pull tips (decided 2026-11-16)", () => {
  test("the 99th percentile", () => {
    expect(pullTipLamports(FIGURES)).toBe(994_990n);
  });

  test("never below 0.0001 SOL nor above 0.005 SOL; the cap without figures", () => {
    expect(pullTipLamports({ p75: 1n, p95: 1n, p99: 1n })).toBe(
      DEFAULT_TIP_LAMPORTS
    );
    expect(pullTipLamports({ p75: 1n, p95: 1n, p99: 10n ** 12n })).toBe(
      MAX_TIP_LAMPORTS
    );
    expect(pullTipLamports(null)).toBe(MAX_TIP_LAMPORTS);
    expect(MAX_TIP_LAMPORTS).toBe(5_000_000n);
  });
});
