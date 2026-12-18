/**
 * The address of GeckoTerminal's embedded chart for a token: the page a
 * token's chart frame shows where charts come from GeckoTerminal
 * (`chart: "geckoterminal"` in the market routes' answers,
 * app/lib/market/types.ts), as they do since 2026-12-14. Candles of the
 * token's own pool, in dollars; the visitor can switch to market cap and to
 * SOL in the frame itself.
 *
 *   geckoterminalChartUrl({ pool }) → "https://www.geckoterminal.com/solana/pools/…?embed=1&…"
 *
 * The options are the ones GeckoTerminal's own builder writes
 * (https://about.geckoterminal.com/embed-charts): the pool's page with the
 * chart alone, without the pool's figures (`info`) and its trades
 * (`swaps`), which Bench shows itself. The theme and the cards' colour it
 * is drawn on are chart-theme.ts's.
 *
 * GeckoTerminal follows mainnet only, and has a page for a pool some
 * seconds after the pool's creation: before that the address answers with
 * a 404 page, which a browser may keep for a minute. So the server says
 * when the frame may open (app/lib/server/first-candles.ts).
 *
 * Nothing but an address ever becomes part of the address: a pool that
 * isn't one is refused.
 *
 * Pure. No server-only code.
 */
import {
  CHART_BACKGROUND,
  chartAddress,
  chartTheme,
  type ChartTheme,
} from "./chart-theme";

/** GeckoTerminal's page of a pool on Solana. */
export const GECKOTERMINAL_POOL_URL =
  "https://www.geckoterminal.com/solana/pools/";

/** The candles' lengths Bench opens the chart with; the visitor can pick any other in the frame. */
export const GECKOTERMINAL_INTERVALS = ["1m", "15m"] as const;
export type GeckoTerminalInterval = (typeof GECKOTERMINAL_INTERVALS)[number];

/**
 * How long a token counts as new here: its first 6 hours. Its chart opens
 * with 1-minute candles then, with 15-minute ones after. With 15 minutes
 * from the start, a token's first quarter of an hour would be one candle.
 */
export const NEW_TOKEN_CHART_SECONDS = 6 * 3_600;

/** The candles' length for a token launched at `launchedAt`, at `at` (both unix seconds). */
export function geckoterminalIntervalFor(
  launchedAt: number,
  at: number
): GeckoTerminalInterval {
  return at - launchedAt < NEW_TOKEN_CHART_SECONDS ? "1m" : "15m";
}

export type GeckoTerminalChartInput = {
  /** The token's pool: the chart shows it and no other. */
  pool: string;
  /** Default: dark. */
  theme?: ChartTheme;
  /** Default: 15 minutes. */
  interval?: GeckoTerminalInterval;
};

/**
 * The chart of `pool`. Throws if it isn't a base58 address, or the theme or
 * the interval isn't one Bench uses.
 */
export function geckoterminalChartUrl(input: GeckoTerminalChartInput): string {
  const pool = chartAddress(input.pool, "pool");
  const theme = chartTheme(input.theme);
  const interval = input.interval ?? "15m";
  if (!GECKOTERMINAL_INTERVALS.includes(interval))
    throw new Error("Not a chart interval");

  const url = new URL(pool, GECKOTERMINAL_POOL_URL);
  url.search = new URLSearchParams({
    embed: "1",
    info: "0",
    swaps: "0",
    grayscale: "0",
    light_chart: theme === "light" ? "1" : "0",
    chart_type: "price",
    resolution: interval,
    // The colour without its "#", as GeckoTerminal takes it.
    bg_color: CHART_BACKGROUND[theme].slice(1),
  }).toString();
  return url.toString();
}
