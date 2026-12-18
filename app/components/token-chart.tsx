"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import { birdeyeChartUrl } from "../lib/market/birdeye-chart";
import {
  chartKeptApart,
  chartMemoryTheme,
  keepChartMemory,
  subscribeToChartMemory,
} from "../lib/market/chart-memory";
import { chartThemeForSite, type ChartTheme } from "../lib/market/chart-theme";
import {
  geckoterminalChartUrl,
  type GeckoTerminalInterval,
} from "../lib/market/geckoterminal-chart";
import type { ChartSource } from "../lib/market/types";

const subscribe = () => () => {};

/**
 * What keeps a frame's memory apart from the other theme's chart
 * (chart-memory.ts): a `credentialless` frame, which the browser gives a
 * memory of its own that lasts for the visit. Chrome, Edge and the other
 * Chromium browsers do that; elsewhere the attribute means nothing. Such a
 * frame gets none of the browser's saved files either, so it is the frame
 * of one theme only: the one this browser didn't show the chart in first.
 */
const KEPT_APART = { credentialless: true };

/**
 * The site's loading sign (bench.css: .ldr; bench-ui.tsx: LoadingSign), in
 * the middle of the chart's place. The dev pages have a stylesheet of their
 * own, without the sign: there the place is empty until the chart comes.
 */
const waiting = (
  <span className="absolute inset-0 flex items-center justify-center">
    <span className="ldr" role="status" aria-label="Loading the chart" />
  </span>
);

/**
 * A token's price chart (docs/docs-index.md, steps 8, 61 and 62;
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
 *   otherwise. The site's theme is known in the browser only, and so is
 *   which theme's chart the browser keeps, so the frame is drawn there,
 *   once: it never loads in one theme and again in the other.
 * - **One theme's chart keeps its memory apart** (chart-memory.ts): the
 *   theme this browser didn't show GeckoTerminal's chart in first. A
 *   visitor who stays in one theme has the ordinary frame.
 * - **The site's loading sign turns in its place** until the chart's page
 *   has loaded. That page draws over the sign as soon as it draws at all.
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
  // match it: neither the site's theme nor what the browser keeps is known
  // until after that.
  const inBrowser = useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
  const kept = useSyncExternalStore(
    subscribeToChartMemory,
    chartMemoryTheme,
    () => null
  );
  const box = `relative overflow-hidden rounded-xl border border-border bg-card ${className}`;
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

  // The frame waits for the browser, in a box of the frame's own look, so
  // nothing changes shape when it comes.
  if (!inBrowser) return <div className={box}>{waiting}</div>;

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

  const apart = source === "geckoterminal" && chartKeptApart(kept, shownTheme);
  return (
    <ChartFrame
      // A frame of its own for each address, and for each kind of memory:
      // switching the theme draws a new one, and leaves no step behind for
      // the browser's back button.
      key={apart ? `${url} apart` : url}
      url={url}
      title={
        source === "geckoterminal"
          ? "Price chart, by GeckoTerminal"
          : "Price chart, by Birdeye"
      }
      apart={apart}
      // Only GeckoTerminal's chart remembers, and only the first one shown
      // settles which theme keeps that.
      keeps={source === "geckoterminal" && kept === null ? shownTheme : null}
      className={box}
    />
  );
}

/**
 * The frame in its box, over the loading sign, which is gone once the
 * frame's page has loaded.
 *
 * Where `keeps` names a theme, this is the first of GeckoTerminal's charts
 * the browser shows. It notes the theme as the frame is drawn, before the
 * visitor can do anything in it (chart-memory.ts): what they do there, the
 * page can't see.
 */
function ChartFrame({
  url,
  title,
  apart,
  keeps,
  className,
}: {
  url: string;
  title: string;
  /** Whether the frame keeps its memory apart (KEPT_APART). */
  apart: boolean;
  keeps: ChartTheme | null;
  className: string;
}) {
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    if (keeps) keepChartMemory(keeps);
  }, [keeps]);

  return (
    <div className={className}>
      {!loaded && waiting}
      <iframe
        src={url}
        title={title}
        loading="lazy"
        referrerPolicy="no-referrer"
        sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
        {...(apart ? KEPT_APART : {})}
        onLoad={() => setLoaded(true)}
        className="absolute inset-0 h-full w-full"
      />
    </div>
  );
}
