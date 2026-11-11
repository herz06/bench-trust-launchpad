"use client";

import {
  birdeyeChartUrl,
  type BirdeyeChartTheme,
} from "../lib/market/birdeye-chart";
import type { ChartSource } from "../lib/market/types";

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
  theme?: BirdeyeChartTheme;
  /** The candles' length as the widget names it ("15", "60", "1D"). */
  interval?: string;
  /** The frame's size. */
  className?: string;
}) {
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

  let url: string;
  try {
    url = birdeyeChartUrl({ mint, pool, theme, interval });
  } catch {
    // Nothing but an address ever becomes part of the frame's address.
    return note("This token's chart can't be shown.");
  }

  return (
    <iframe
      src={url}
      title="Price chart, by Birdeye"
      loading="lazy"
      referrerPolicy="no-referrer"
      sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
      className={`rounded-xl border border-border bg-card ${className}`}
    />
  );
}
