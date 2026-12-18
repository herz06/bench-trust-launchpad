/**
 * Which theme's chart this browser keeps (docs/docs-index.md, step 62).
 *
 * GeckoTerminal's page remembers a visitor's chart once they change it, the
 * colour of its text with it, and draws it so in the other theme too: prices
 * chosen in light were black on the dark page (seen 2026-12-14, and told to
 * CoinGecko). So the two themes' charts must not share what it remembers. A
 * `credentialless` frame has a memory of its own, which lasts for the visit
 * (Chrome, Edge and the other Chromium browsers; elsewhere the attribute
 * means nothing). But such a frame gets none of the files the browser has
 * saved either: the chart's program, 2.8 MB, came again at the first chart
 * of every visit and 0.7 MB of it at every chart after, where an ordinary
 * frame asks for about 50 kB (measured 2026-12-16). So only one theme has
 * that frame, and it is the one this browser didn't show the chart in first:
 *
 * - The theme the chart is first shown in keeps the ordinary frame, and with
 *   it what GeckoTerminal remembers. That theme is noted here, the moment
 *   its frame is drawn.
 * - From then on the other theme's frame is the `credentialless` one.
 *
 * So a visitor who stays in one theme has the ordinary frame, whichever
 * theme that is. Before 2026-12-16 the dark chart's frame was the
 * `credentialless` one for everybody.
 *
 * The note is written when the chart is shown, not when it is used, because
 * a page can't see what a visitor does in another site's frame. A click or a
 * tap could be noticed, since the frame takes the focus. Turning the wheel
 * over the chart's price scale takes none, and GeckoTerminal saved the chart
 * for it all the same (measured 2026-12-16).
 *
 * The note is one word in localStorage, "light" or "dark". It names nobody,
 * and it stays at sign-out (app/lib/session/member-notes.ts), as what it
 * tells of stays: GeckoTerminal's own memory. It is never changed once
 * written. Were it to follow the theme shown last, that theme's ordinary
 * frame would open the chart the other one saved.
 *
 * Where the browser keeps nothing (no storage, or one that refuses), the
 * rule is the one from before: light keeps the ordinary frame.
 *
 * No server-only code.
 */
import type { ChartTheme } from "./chart-theme";

/** The item's name in localStorage; its value is the theme. */
export const CHART_MEMORY_KEY = "bench-chart-memory";

/** The theme with the ordinary frame where no note can be kept. */
export const CHART_MEMORY_WITHOUT_STORAGE: ChartTheme = "light";

/** What the note needs of `localStorage`: tests pass their own. */
export type ChartMemoryStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): ChartMemoryStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

const asTheme = (value: string | null): ChartTheme | null =>
  value === "light" || value === "dark" ? value : null;

/** Storages that took no note when one was written. */
const refused = new WeakSet<ChartMemoryStorage>();

/** Those to tell when the note is settled (subscribeToChartMemory). */
const listeners = new Set<() => void>();

/**
 * The theme whose chart this browser keeps. Null until a chart has been
 * shown: keepChartMemory settles it then.
 */
export function chartMemoryTheme(
  storage: ChartMemoryStorage | null = browserStorage()
): ChartTheme | null {
  if (!storage) return CHART_MEMORY_WITHOUT_STORAGE;
  try {
    const held = asTheme(storage.getItem(CHART_MEMORY_KEY));
    if (held) return held;
  } catch {
    return CHART_MEMORY_WITHOUT_STORAGE;
  }
  return refused.has(storage) ? CHART_MEMORY_WITHOUT_STORAGE : null;
}

/**
 * Notes that the chart is shown in `theme`, with the ordinary frame. The
 * first theme noted stays (see above). Returns the theme that keeps the
 * ordinary frame from now on.
 */
export function keepChartMemory(
  theme: ChartTheme,
  storage: ChartMemoryStorage | null = browserStorage()
): ChartTheme {
  if (!storage) return CHART_MEMORY_WITHOUT_STORAGE;
  let kept: ChartTheme = CHART_MEMORY_WITHOUT_STORAGE;
  try {
    const held = asTheme(storage.getItem(CHART_MEMORY_KEY));
    if (held) return held;
    storage.setItem(CHART_MEMORY_KEY, theme);
    // Read again: a storage may take a note without a word and keep none.
    if (storage.getItem(CHART_MEMORY_KEY) === theme) kept = theme;
    else refused.add(storage);
  } catch {
    refused.add(storage);
  }
  for (const listener of listeners) listener();
  return kept;
}

/**
 * Whether the chart shown in `shown` must keep its memory apart: the other
 * theme's chart holds what GeckoTerminal remembers.
 */
export function chartKeptApart(
  kept: ChartTheme | null,
  shown: ChartTheme
): boolean {
  return kept !== null && kept !== shown;
}

/**
 * Calls `listener` whenever the note is settled, in this tab or in another
 * (for React's useSyncExternalStore). Returns what ends it.
 */
export function subscribeToChartMemory(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    // No key: the whole storage was cleared.
    if (event.key === null || event.key === CHART_MEMORY_KEY) listener();
  };
  listeners.add(listener);
  globalThis.addEventListener?.("storage", onStorage);
  return () => {
    listeners.delete(listener);
    globalThis.removeEventListener?.("storage", onStorage);
  };
}
