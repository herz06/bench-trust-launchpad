import { describe, expect, test } from "bun:test";
import { CHART_BACKGROUND, chartThemeForSite } from "./chart-theme";
import {
  geckoterminalChartUrl,
  geckoterminalIntervalFor,
  NEW_TOKEN_CHART_SECONDS,
} from "./geckoterminal-chart";

/** An address standing in for a token's pool. */
const POOL = "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu";

describe("geckoterminalChartUrl", () => {
  test("the token's own pool with the chart alone: 15-minute candles of the price, dark, on the cards' colour", () => {
    expect(geckoterminalChartUrl({ pool: POOL })).toBe(
      `https://www.geckoterminal.com/solana/pools/${POOL}?embed=1&info=0&swaps=0&grayscale=0&light_chart=0&chart_type=price&resolution=15m&bg_color=0A1A1C`
    );
  });

  test("the theme and the interval can be chosen", () => {
    const url = new URL(
      geckoterminalChartUrl({ pool: POOL, theme: "light", interval: "1m" })
    );
    expect(url.origin).toBe("https://www.geckoterminal.com");
    expect(url.pathname).toBe(`/solana/pools/${POOL}`);
    expect([...url.searchParams]).toEqual([
      ["embed", "1"],
      // Without the pool's figures and its trades: Bench shows its own.
      ["info", "0"],
      ["swaps", "0"],
      ["grayscale", "0"],
      ["light_chart", "1"],
      ["chart_type", "price"],
      ["resolution", "1m"],
      // The light cards' colour, without its "#".
      ["bg_color", CHART_BACKGROUND.light.slice(1)],
    ]);
  });

  test("refuses a pool that isn't a base58 address", () => {
    for (const bad of [
      "",
      "TT 10",
      POOL.slice(0, 31),
      `${POOL}11`,
      `0${POOL.slice(1)}`,
      "1".repeat(44),
      // Text that would change where the frame points.
      `${POOL}?embed=0`,
      `${POOL}/../../x`,
      `${POOL}#x`,
      ` ${POOL}`,
      "https://evil.example/solana/pools/x",
      "//evil.example/x",
      "javascript:alert(1)",
      undefined,
      null,
      7,
      [POOL],
    ])
      expect(() => geckoterminalChartUrl({ pool: bad as string })).toThrow(
        "The pool isn't a base58 address"
      );
  });

  test("refuses a theme or an interval Bench doesn't use", () => {
    for (const theme of ["", "system", "light&x=1"])
      expect(() =>
        geckoterminalChartUrl({ pool: POOL, theme: theme as "dark" })
      ).toThrow("The theme is dark or light");
    for (const interval of ["", "15", "1M", "15m&embed=0", "1D", 15])
      expect(() =>
        geckoterminalChartUrl({ pool: POOL, interval: interval as "15m" })
      ).toThrow("Not a chart interval");
  });

  test("every address that passes stays one path segment", () => {
    // The lowest and the highest address there are, and the shortest.
    for (const address of [
      "11111111111111111111111111111111",
      "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG",
      "So11111111111111111111111111111111111111112",
    ]) {
      const url = new URL(geckoterminalChartUrl({ pool: address }));
      expect(url.origin).toBe("https://www.geckoterminal.com");
      expect(url.pathname).toBe(`/solana/pools/${address}`);
      expect(url.hash).toBe("");
      expect([...url.searchParams]).toHaveLength(8);
    }
  });

  test("what the site's theme gives is a theme the address takes", () => {
    for (const siteTheme of ["light", "dark", undefined])
      expect(
        new URL(
          geckoterminalChartUrl({
            pool: POOL,
            theme: chartThemeForSite(siteTheme),
          })
        ).searchParams.get("light_chart")
      ).toBe(siteTheme === "light" ? "1" : "0");
  });
});

describe("geckoterminalIntervalFor", () => {
  const LAUNCHED = 1_800_000_000;

  test("1-minute candles in a token's first 6 hours, 15-minute ones from then on", () => {
    expect(NEW_TOKEN_CHART_SECONDS).toBe(21_600);
    for (const age of [0, 1, 900, 21_599])
      expect(geckoterminalIntervalFor(LAUNCHED, LAUNCHED + age)).toBe("1m");
    for (const age of [21_600, 86_400, 365 * 86_400])
      expect(geckoterminalIntervalFor(LAUNCHED, LAUNCHED + age)).toBe("15m");
  });

  test("a launch a moment after the numbers were read counts as new", () => {
    expect(geckoterminalIntervalFor(LAUNCHED, LAUNCHED - 3)).toBe("1m");
  });
});
