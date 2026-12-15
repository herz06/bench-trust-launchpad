"use client";

import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import { birdeyeChartUrl } from "../lib/market/birdeye-chart";
import { chartThemeForSite, type ChartTheme } from "../lib/market/chart-theme";
import {
  geckoterminalChartUrl,
  type GeckoTerminalInterval,
} from "../lib/market/geckoterminal-chart";
import type { ChartSource } from "../lib/market/types";

const subscribe = () => () => {};

/**
 * GeckoTerminal's page remembers a visitor's chart once they change its
 * candles or its currency, the colour of its text with it, and draws it so
 * in the other theme too: prices chosen in light were black on the dark page
 * (seen 2026-12-14). So the two themes' charts don't share what it remembers:
 * the dark one's frame is a `credentialless` one, which the browser gives a
 * memory of its own that lasts for the visit. Chrome, Edge and the other
 * Chromium browsers do that; elsewhere the attribute means nothing.
 */
const KEPT_APART = { credentialless: true };

/**
 * A token's price chart (docs/docs-index.md, steps 8 and 61;
 * docs/decisions/charts-and-market-data.md): GeckoTerminal's embedded
 * chart, or Birdeye's, pinned to the token's own pool. Bench keeps no
 * candles of its own.
 *
 * - **Where the chart comes from** is the server's answer (`chart` in the
 *   market routes, app/lib/market/types.ts). Both follow mainnet only, so
 *   every other cluster has `"none"` and gets a note in the chart's place.
 *   So does a token launched moments ago (`"soon"`), until GeckoTerminal
 *   has its first candle: the page's next answers bring the chart.
 * - **The frame is GeckoTerminal's or Birdeye's page**, in the visitor's
 *   browser. It is sandboxed: it runs its own scripts and can open a link in
 *   a new tab, and it can't move this page elsewhere or read anything of it.
 *   It is sent no referrer, and loads only when it scrolls into view.
 * - **A pull isn't marked on it.** Nobody can add a marker to another
 *   site's frame; the page lists the token's pulls beside it. The numbers
 *   beside it (price, market cap, "trusted with") are Bench's own, from the
 *   chain.
 * - **It follows the site's light/dark switch** unless a theme is given:
 *   the chart's light theme where the site is light, its dark one
 *   otherwise. The site's theme is known in the browser only, so the frame
 *   is drawn there, once: it never loads in one theme and again in the
 *   other.
 */
export function TokenChart({
  source,
  mint,
  pool,
  theme,
  interval,
  className = "h-[420px] w-full",
}: {
  source: ChartSource;
  /** The token's mint and its pool, as the market routes give them. */
  mint: string;
  pool: string;
  /** Default: the site's own, as its light/dark switch has it. */
  theme?: ChartTheme;
  /** The candles' length GeckoTerminal's chart opens with (geckoterminalIntervalFor); Birdeye's opens with 15 minutes. */
  interval?: GeckoTerminalInterval;
  /** The frame's size. */
  className?: string;
}) {
  const { resolvedTheme } = useTheme();
  // False on the server and for the browser's first render, which must
  // match it: the site's theme isn't known until after that.
  const inBrowser = useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
  const note = (text: string) => (
    <div
      className={`flex items-center justify-center rounded-xl border border-dashed border-border bg-card px-6 text-center text-sm text-muted ${className}`}
    >
      {text}
    </div>
  );

  if (source === "soon")
    return note("The chart appears here within a minute of the launch.");
  if (source !== "geckoterminal" && source !== "birdeye")
    return note(
      "Charts are shown on mainnet: the service that draws them doesn't follow this cluster."
    );

  // Without a theme of its own the frame waits for the site's, in a box of
  // the frame's own look, so nothing changes shape when it comes.
  if (!theme && !inBrowser)
    return (
      <div className={`rounded-xl border border-border bg-card ${className}`} />
    );

  const shownTheme = theme ?? chartThemeForSite(resolvedTheme);
  let url: string;
  try {
    url =
      source === "geckoterminal"
        ? geckoterminalChartUrl({ pool, theme: shownTheme, interval })
        : birdeyeChartUrl({ mint, pool, theme: shownTheme });
  } catch {
    // Nothing but an address ever becomes part of the frame's address.
    return note("This token's chart can't be shown.");
  }

  return (
    <iframe
      // A frame of its own for each address: switching the theme draws a
      // new one, and leaves no step behind for the browser's back button.
      key={url}
      src={url}
      title={
        source === "geckoterminal"
          ? "Price chart, by GeckoTerminal"
          : "Price chart, by Birdeye"
      }
      loading="lazy"
      referrerPolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      {...(source === "geckoterminal" && shownTheme === "dark"
        ? KEPT_APART
        : {})}
      className={`rounded-xl border border-border bg-card ${className}`}
    />
  );
}
