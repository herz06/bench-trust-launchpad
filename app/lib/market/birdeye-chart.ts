/**
 * The address of Birdeye's embedded chart for a token: the page a token's
 * chart frame shows where charts come from Birdeye (`chart: "birdeye"` in
 * the market routes' answers, app/lib/market/types.ts), which is where the
 * server's MARKET_DATA_SOURCE says so: GeckoTerminal's is the default since
 * 2026-12-14 (geckoterminal-chart.ts). Candles of the token's own pool, in
 * UTC, without the drawing toolbar.
 *
 *   birdeyeChartUrl({ mint, pool }) → "https://embed.birdeye.so/tv-widget/…"
 *
 * Nothing but an address ever becomes part of the address: a mint or a pool
 * that isn't one is refused.
 *
 * The widget has a dark and a light theme, and takes the colour of the
 * page's cards (chart-theme.ts) to draw on. It hands the colour to
 * TradingView, one `key:value` to a parameter, the only form it reads: the
 * chart itself through `chartOverrides`, the toolbars above and below it
 * through `cssCustomProperties`. The thin lines between them, the grid and
 * the "Powered by Birdeye" strip keep Birdeye's colours.
 *
 * Pure. No server-only code.
 */
import {
  CHART_BACKGROUND,
  chartAddress,
  chartTheme,
  type ChartTheme,
} from "./chart-theme";

/** Birdeye's embedded TradingView widget. */
export const BIRDEYE_CHART_BASE_URL = "https://embed.birdeye.so/tv-widget/";

export type BirdeyeChartInput = {
  /** The token's mint. */
  mint: string;
  /** The token's pool: the chart shows this pair only. */
  pool: string;
  /** Default: dark. */
  theme?: ChartTheme;
  /**
   * The candles' length as the widget names it: minutes ("1", "15", "60",
   * "240"), or days and weeks ("1D", "1W"). Default: 15 minutes.
   */
  interval?: string;
};

/** A count of minutes, or a count with D, W or M: nothing else is an interval. */
const INTERVAL = /^[0-9]{1,4}[DWM]?$/;

/**
 * The chart of `mint` traded in `pool`. Throws if either isn't a base58
 * address, or the theme or the interval isn't one the widget knows.
 */
export function birdeyeChartUrl(input: BirdeyeChartInput): string {
  const mint = chartAddress(input.mint, "mint");
  const pool = chartAddress(input.pool, "pool");
  const theme = chartTheme(input.theme);
  const interval = input.interval ?? "15";
  if (typeof interval !== "string" || !INTERVAL.test(interval))
    throw new Error("Not a chart interval");

  const background = CHART_BACKGROUND[theme];

  const url = new URL(mint, BIRDEYE_CHART_BASE_URL);
  const query = new URLSearchParams({
    chain: "solana",
    viewMode: "pair",
    pairAddress: pool,
    chartInterval: interval,
    chartType: "CANDLE",
    chartTimezone: "UTC",
    chartLeftToolbar: "hide",
    theme,
  });
  query.append("chartOverrides", "paneProperties.backgroundType:solid");
  query.append("chartOverrides", `paneProperties.background:${background}`);
  query.append(
    "cssCustomProperties",
    `--tv-color-pane-background:${background}`
  );
  url.search = query.toString();
  return url.toString();
}
