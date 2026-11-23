/**
 * The address of Birdeye's embedded chart for a token: the page a token's
 * chart frame shows where charts come from Birdeye (`chart: "birdeye"` in
 * the market routes' answers, app/lib/market/types.ts). Candles of the
 * token's own pool, in UTC, without the drawing toolbar.
 *
 *   birdeyeChartUrl({ mint, pool }) → "https://embed.birdeye.so/tv-widget/…"
 *
 * Nothing but an address ever becomes part of the address: a mint or a pool
 * that isn't one is refused, so no text from elsewhere can change where the
 * frame points.
 *
 * The widget has a dark and a light theme. A token's chart takes the one
 * the site is shown in (docs/docs-index.md, step 8): `chartThemeForSite`.
 *
 * Pure. No server-only code.
 */
import { isAddress } from "@solana/kit";

/** Birdeye's embedded TradingView widget. */
export const BIRDEYE_CHART_BASE_URL = "https://embed.birdeye.so/tv-widget/";

export type BirdeyeChartTheme = "dark" | "light";

/**
 * The widget's theme for the site's own, as the site's light/dark switch
 * has it: light where the site is light, dark otherwise. Dark is what holds
 * before the browser knows, as on the dev pages, which open dark; the real
 * pages open light (site-providers.tsx).
 */
export function chartThemeForSite(
  siteTheme: string | undefined
): BirdeyeChartTheme {
  return siteTheme === "light" ? "light" : "dark";
}

export type BirdeyeChartInput = {
  /** The token's mint. */
  mint: string;
  /** The token's DAMM v2 pool: the chart shows this pair only. */
  pool: string;
  /** Default: dark. */
  theme?: BirdeyeChartTheme;
  /**
   * The candles' length as the widget names it: minutes ("1", "15", "60",
   * "240"), or days and weeks ("1D", "1W"). Default: 15 minutes.
   */
  interval?: string;
};

/** A count of minutes, or a count with D, W or M: nothing else is an interval. */
const INTERVAL = /^[0-9]{1,4}[DWM]?$/;

function base58Address(value: string, what: string): string {
  if (typeof value !== "string" || !isAddress(value))
    throw new Error(`The ${what} isn't a base58 address`);
  return value;
}

/**
 * The chart of `mint` traded in `pool`. Throws if either isn't a base58
 * address, or the theme or the interval isn't one the widget knows.
 */
export function birdeyeChartUrl(input: BirdeyeChartInput): string {
  const mint = base58Address(input.mint, "mint");
  const pool = base58Address(input.pool, "pool");
  const theme = input.theme ?? "dark";
  if (theme !== "dark" && theme !== "light")
    throw new Error("The theme is dark or light");
  const interval = input.interval ?? "15";
  if (typeof interval !== "string" || !INTERVAL.test(interval))
    throw new Error("Not a chart interval");

  const url = new URL(mint, BIRDEYE_CHART_BASE_URL);
  url.search = new URLSearchParams({
    chain: "solana",
    viewMode: "pair",
    pairAddress: pool,
    chartInterval: interval,
    chartType: "CANDLE",
    chartTimezone: "UTC",
    chartLeftToolbar: "hide",
    theme,
  }).toString();
  return url.toString();
}
