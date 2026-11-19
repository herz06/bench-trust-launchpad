import "server-only";
import {
  DEFAULT_TIP_LAMPORTS,
  MAX_TIP_LAMPORTS,
  TRADE_MAX_TIP_LAMPORTS,
} from "../jito/tip";

/**
 * Jito's live tip figures (docs/creator-withdrawal-model.md, Pull without
 * warning 5; Fees, large trades): what recently landed bundles tipped, from
 * Jito's public figures, which need no key. A page can't read them itself
 * (they answer only Jito's own explorer), so Bench's server reads them at
 * most once a minute and hands pages what follows from them, with the
 * trade's config and the pull's.
 *
 * - A large trade tips a random amount between the 75th and the 95th
 *   percentile (`tradeTipBand`), at least 10,000 and at most 500,000
 *   lamports. The page refuses a band outside its own limits.
 * - A pull tips the 99th percentile (`pullTipLamports`), at least 0.0001
 *   and at most 0.005 SOL (decided 2026-11-16).
 *
 * Without figures (Jito's endpoint unreachable, an answer that isn't
 * numbers, or the last good figures older than ten minutes), a trade tips
 * 100,000 lamports and a pull the cap: an outbid pull costs the owner a new
 * passkey approval, a few hundredths of a cent more doesn't.
 */

export const JITO_TIP_FLOOR_URL =
  "https://bundles.jito.wtf/api/v1/bundles/tip_floor";
/** How often the figures are read at the most. */
export const JITO_TIP_REFRESH_MS = 60_000;
/** How long the last good figures stand in for a read that failed. */
export const JITO_TIP_STALE_MS = 600_000;
/** How long one read may take. */
const READ_TIMEOUT_MS = 5_000;

/** Percentiles of recently landed tips, in lamports. */
export type JitoTipFigures = { p75: bigint; p95: bigint; p99: bigint };

/** The least a large trade's band starts at. */
export const TRADE_TIP_LOW_LAMPORTS = 10_000n;
/** What a large trade tips without figures. */
export const TRADE_TIP_WITHOUT_FIGURES = 100_000n;

const clamp = (value: bigint, low: bigint, high: bigint) =>
  value < low ? low : value > high ? high : value;

/**
 * The band a large trade's tip is drawn from: the 75th to the 95th
 * percentile, each within 10,000 to 500,000 lamports.
 */
export function tradeTipBand(figures: JitoTipFigures | null): {
  low: bigint;
  high: bigint;
} {
  if (!figures)
    return { low: TRADE_TIP_WITHOUT_FIGURES, high: TRADE_TIP_WITHOUT_FIGURES };
  const low = clamp(
    figures.p75,
    TRADE_TIP_LOW_LAMPORTS,
    TRADE_MAX_TIP_LAMPORTS
  );
  const high = clamp(figures.p95, low, TRADE_MAX_TIP_LAMPORTS);
  return { low, high };
}

/** What a pull tips: the 99th percentile, within 0.0001 to 0.005 SOL; the cap without figures. */
export function pullTipLamports(figures: JitoTipFigures | null): bigint {
  if (!figures) return MAX_TIP_LAMPORTS;
  return clamp(figures.p99, DEFAULT_TIP_LAMPORTS, MAX_TIP_LAMPORTS);
}

/** An amount of SOL as Jito writes it (a number), in lamports; null for anything else. */
function lamportsOf(sol: unknown): bigint | null {
  if (typeof sol !== "number" || !Number.isFinite(sol) || sol < 0) return null;
  return BigInt(Math.round(sol * 1e9));
}

/** Jito's answer (an array whose first entry carries the percentiles in SOL), or null. */
export function parseTipFloor(body: unknown): JitoTipFigures | null {
  const first: unknown = Array.isArray(body) ? body[0] : null;
  if (typeof first !== "object" || first === null) return null;
  const row = first as Record<string, unknown>;
  const p75 = lamportsOf(row.landed_tips_75th_percentile);
  const p95 = lamportsOf(row.landed_tips_95th_percentile);
  const p99 = lamportsOf(row.landed_tips_99th_percentile);
  if (p75 === null || p95 === null || p99 === null) return null;
  return { p75, p95, p99 };
}

/** What a process keeps of the figures between reads. */
export type JitoTipsCache = {
  figures: JitoTipFigures | null;
  /** When the figures were last read, good or not (ms). */
  readAt: number;
  /** When good figures were last read (ms). */
  goodAt: number;
  pending: Promise<JitoTipFigures | null> | null;
};

export function createJitoTipsCache(): JitoTipsCache {
  return {
    figures: null,
    readAt: -Infinity,
    goodAt: -Infinity,
    pending: null,
  };
}

// One cache for the whole process: each route's modules load apart, and
// process-wide state in this app belongs on globalThis (as db.ts keeps its
// pool), so that every route asks Jito at most once a minute.
const CACHE_KEY = Symbol.for("bench.jitoTips");
function processCache(): JitoTipsCache {
  const scope = globalThis as { [CACHE_KEY]?: JitoTipsCache };
  return (scope[CACHE_KEY] ??= createJitoTipsCache());
}

/**
 * Jito's figures, read again only once a minute has passed since the last
 * read, good or not. Never throws: a failed read keeps the last good figures
 * for up to ten minutes, then answers null.
 */
export async function readJitoTipFigures(
  deps: {
    fetch?: typeof fetch;
    now?: () => number;
    cache?: JitoTipsCache;
  } = {}
): Promise<JitoTipFigures | null> {
  const cache = deps.cache ?? processCache();
  const now = deps.now ?? Date.now;
  if (now() - cache.readAt < JITO_TIP_REFRESH_MS) return cache.figures;
  if (cache.pending) return cache.pending;
  const read = async (): Promise<JitoTipFigures | null> => {
    let figures: JitoTipFigures | null = null;
    try {
      const response = await (deps.fetch ?? fetch)(JITO_TIP_FLOOR_URL, {
        cache: "no-store",
        signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      });
      if (response.ok) figures = parseTipFloor(await response.json());
    } catch {
      figures = null;
    }
    const at = now();
    cache.readAt = at;
    if (figures) {
      cache.figures = figures;
      cache.goodAt = at;
    } else if (at - cache.goodAt > JITO_TIP_STALE_MS) cache.figures = null;
    return cache.figures;
  };
  cache.pending = read().finally(() => {
    cache.pending = null;
  });
  return cache.pending;
}
