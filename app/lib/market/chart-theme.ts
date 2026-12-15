/**
 * What the two embedded charts share (geckoterminal-chart.ts,
 * birdeye-chart.ts): the theme a token's chart takes from the site, the
 * colour it is drawn on, and the one check on what becomes part of a
 * frame's address.
 *
 * Pure. No server-only code.
 */
import { isAddress } from "@solana/kit";

/** Both charts have a dark and a light look. */
export type ChartTheme = "dark" | "light";

/**
 * What the chart and its toolbars are drawn on: the colour of the token
 * page's cards, `--bg` in app/(site)/bench.css, light and dark (the user,
 * 2026-12-03: "card's background so the chart blends into the page"; the
 * theme test checks that the two stay the same). How each chart is told is
 * its own file's.
 */
export const CHART_BACKGROUND: Readonly<Record<ChartTheme, string>> = {
  light: "#FFFFFF",
  dark: "#0A1A1C",
};

/**
 * The chart's theme for the site's own, as the site's light/dark switch has
 * it: light where the site is light, dark otherwise. Dark is what holds
 * before the browser knows, as on the dev pages, which open dark; the real
 * pages open light (site-providers.tsx).
 */
export function chartThemeForSite(siteTheme: string | undefined): ChartTheme {
  return siteTheme === "light" ? "light" : "dark";
}

/**
 * `value`, if it is a base58 address; throws otherwise, naming `what` it
 * should have been. Nothing but an address ever becomes part of a frame's
 * address, so no text from elsewhere can change where the frame points.
 */
export function chartAddress(value: string, what: string): string {
  if (typeof value !== "string" || !isAddress(value))
    throw new Error(`The ${what} isn't a base58 address`);
  return value;
}

/** `value`, if it is a theme; throws otherwise. Default: dark. */
export function chartTheme(value: ChartTheme | undefined): ChartTheme {
  const theme = value ?? "dark";
  if (theme !== "dark" && theme !== "light")
    throw new Error("The theme is dark or light");
  return theme;
}
