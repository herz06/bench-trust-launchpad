"use client";

import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import {
  birdeyeChartUrl,
  chartThemeForSite,
  type BirdeyeChartTheme,
} from "../lib/market/birdeye-chart";
import type { ChartSource } from "../lib/market/types";

const subscribe = () => () => {};

/**
 * A token's price chart (docs/docs-index.md, step 8;
 * docs/decisions/charts-and-market-data.md): Birdeye's embedded widget,
 * pinned to the token's own pool. Bench keeps no candles of its own.
 *
 * - **Where charts come from** is the server's answer (`chart` in the market
 *   routes, app/lib/market/types.ts). Birdeye follows mainnet only, so every
 *   other cluster has `"none"` and gets a note in the chart's place.
 * - **The frame is Birdeye's page**, in the visitor's browser. It is
 *   sandboxed: it runs its own scripts and can open a link in a new tab, and
 *   it can't move this page elsewhere or read anything of it. It is sent no
 *   referrer, and loads only when it scrolls into view.
 * - **A pull isn't marked on it.** Nobody can add a marker to Birdeye's
 *   frame; the page lists the token's pulls beside it. The numbers beside
 *   it (price, market cap, "trusted with") are Bench's own, from the chain.
 * - **It follows the site's light/dark switch** unless a theme is given:
 *   the widget's light theme where the site is light, its dark one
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
  /** The token's mint and its DAMM v2 pool, as the market routes give them. */
  mint: string;
  pool: string;
  /** Default: the site's own, as its light/dark switch has it. */
  theme?: BirdeyeChartTheme;
  /** The candles' length as the widget names it ("15", "60", "1D"). */
  interval?: string;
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

  if (source !== "birdeye")
    return note(
      "Charts are shown on mainnet: Birdeye, which draws them, doesn't follow this cluster."
    );

  // Without a theme of its own the frame waits for the site's, in a box of
  // the frame's own look, so nothing changes shape when it comes.
  if (!theme && !inBrowser)
    return (
      <div className={`rounded-xl border border-border bg-card ${className}`} />
    );

  let url: string;
  try {
    url = birdeyeChartUrl({
      mint,
      pool,
      theme: theme ?? chartThemeForSite(resolvedTheme),
      interval,
    });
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
      title="Price chart, by Birdeye"
      loading="lazy"
      referrerPolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      className={`rounded-xl border border-border bg-card ${className}`}
    />
  );
}
