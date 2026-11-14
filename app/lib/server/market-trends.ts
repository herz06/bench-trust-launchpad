import "server-only";
import { isAddress } from "@solana/kit";
import type { ChartSource, MarketTrend } from "../market/types";
import type { BirdeyeGate } from "./birdeye-gate";

/**
 * Each live token's last 24 hours and its 7-day line, from Birdeye's API
 * (decided 2026-11-14, with what each request costs):
 *
 * - **The 24-hour figures** (`change24hPct`, `volume24hUsd`), once an hour
 *   per token: `GET /defi/price_volume/single?address=<mint>&type=24h`, 7
 *   compute units.
 * - **The 7-day line** (`spark7d`): Birdeye's price every 4 hours over the
 *   last 7 days, in dollars, oldest first, at most 42 points; once every 4
 *   hours per token: `GET /defi/history_price?address=<mint>&type=4H&…`,
 *   25 units.
 * - **Mainnet only.** Where Birdeye doesn't follow the cluster (its chart
 *   source isn't Birdeye: market-runtime.ts, CHART_SOURCES), or there is
 *   no key, nothing is fetched, and no token has figures.
 * - **An answer never waits for Birdeye.** `trends` reads what is kept and
 *   nothing else. Where a figure of a token it is asked about is missing or
 *   due, it starts a refresh pass behind the answer, one at a time per
 *   process. So the first answer after the server starts has no figures,
 *   and the next ones fill in as the pass goes.
 * - **A pass** asks for the due figures one by one, each through the
 *   server's one way to Birdeye (birdeye-gate.ts), so 1.1 seconds a figure
 *   at the least: those with nothing to show first, in the order their
 *   tokens were first asked about, then the oldest. It asks for each
 *   figure once at the most.
 * - **Where Birdeye or the way there fails** (429, a refused key, a status
 *   from 500, no answer within 10 seconds, no connection), the pass stops,
 *   and the next starts a minute later at the earliest, with what this one
 *   left. The figure it stopped at waits behind the others then, so that
 *   one which always fails can't keep the rest from being asked for.
 * - **A figure Birdeye answers badly** (another status, or what isn't an
 *   answer) is asked for again when its interval comes round, as if it had
 *   answered.
 * - **A figure is served for a while after its refreshes failed:** the
 *   24-hour ones until they are 3 hours old, the line until it is 12 hours
 *   old. After that there is none, and the page shows "—".
 * - **What isn't a figure is none:** a change that isn't a finite number, a
 *   volume that isn't one from 0; a point of the line without a time or a
 *   finite price above 0. The points are put in order of time, one per
 *   time, the newest 42, and fewer than 2 are no line. A token with no
 *   figure at all has no trend.
 * - **Mints no longer asked about are forgotten,** once answers have gone on
 *   for 10 minutes without them; nothing is forgotten while nobody asks.
 *   What isn't a mint is never asked for.
 * - **The key goes into the requests' header and nowhere else.** A failure
 *   is logged as a code (`[market] trends: http_429`), each code once per
 *   pass; what Birdeye or the network said about it is dropped, since it
 *   could repeat the key.
 *
 * In memory, so per server process: market-runtime.ts keeps one on
 * `globalThis`.
 */

/** Birdeye's 24-hour price change and volume of one token. */
export const BIRDEYE_TREND_DAY_URL =
  "https://public-api.birdeye.so/defi/price_volume/single";
/** Birdeye's price history of one token. */
export const BIRDEYE_TREND_LINE_URL =
  "https://public-api.birdeye.so/defi/history_price";

/** How often a token's 24-hour figures are asked for: every hour. */
export const TRENDS_DAY_REFRESH_MS = 60 * 60_000;
/** How often a token's 7-day line is asked for: every 4 hours, as often as it gains a point. */
export const TRENDS_LINE_REFRESH_MS = 4 * 60 * 60_000;
/** How old a token's 24-hour figures may be served when their refreshes fail: 3 hours. */
export const TRENDS_DAY_STALE_MS = 3 * 60 * 60_000;
/** How old a token's 7-day line may be served when its refreshes fail: 12 hours. */
export const TRENDS_LINE_STALE_MS = 12 * 60 * 60_000;
/** The least time from a pass that stopped on a failure to the next. */
export const TRENDS_RETRY_MS = 60_000;
/** How long answers may go on without a mint before it is forgotten. */
export const TRENDS_FORGET_MS = 10 * 60_000;
/** How long Birdeye gets to answer one request. */
export const TRENDS_TIMEOUT_MS = 10_000;
/** The most points a 7-day line has: one every 4 hours. */
export const SPARK_7D_POINTS = 42;
/** The time a 7-day line spans, in seconds. */
export const SPARK_7D_SECONDS = 7 * 24 * 3_600;

export type MarketTrends = {
  /**
   * By mint, for each of `mints` that has any: its figures as this server
   * last read them from Birdeye (see above). Reads what is kept and nothing
   * else, so it never waits; where a figure is missing or due, it starts a
   * refresh pass behind the answer. Never throws.
   */
  trends(mints: readonly string[]): ReadonlyMap<string, MarketTrend>;
};

/** A token's two kinds of figures: its 24-hour ones, and its 7-day line. */
type Kind = "day" | "line";
const KINDS: readonly Kind[] = ["day", "line"];

type DayFigures = Pick<MarketTrend, "change24hPct" | "volume24hUsd">;

const REFRESH_MS: Record<Kind, number> = {
  day: TRENDS_DAY_REFRESH_MS,
  line: TRENDS_LINE_REFRESH_MS,
};
const STALE_MS: Record<Kind, number> = {
  day: TRENDS_DAY_STALE_MS,
  line: TRENDS_LINE_STALE_MS,
};

/** What is kept of one kind of figures of a token. Times in milliseconds. */
type Figure<T> = {
  /** The last good answer, and when its request began. */
  value?: T;
  readAt?: number;
  /** When it was last asked for, answered or not, unless a failure stopped the pass there. */
  triedAt?: number;
  /**
   * When a failure last stopped a pass at it. Cleared once Birdeye answers
   * it again, well or badly.
   */
  stalledAt?: number;
};

/** What is kept of one token. */
type Kept = {
  /** When an answer last named it. */
  askedAt: number;
  day: Figure<DayFigures>;
  line: Figure<number[] | null>;
};

/** Why a request brought no figures. Fixed words and a status: nothing of the request or the answer. */
type Failure = "timeout" | "unreachable" | `http_${number}` | "bad_answer";

/**
 * Whether a failure is Birdeye's own or the way there's, rather than the
 * token's: the pass stops at it. A refused key (401) or too many requests
 * (429) fail every request alike, and so most likely do a status from 500,
 * no answer in time, and no connection.
 */
const stopsThePass = (failure: Failure): boolean =>
  failure === "timeout" ||
  failure === "unreachable" ||
  failure === "http_401" ||
  failure === "http_429" ||
  /^http_5[0-9]{2}$/.test(failure);

/** Whether a figure is due: never asked for, or last asked for its interval ago or longer. */
function isDue(figure: Figure<unknown>, kind: Kind, at: number): boolean {
  if (figure.triedAt === undefined) return true;
  const since = at - figure.triedAt;
  // A clock that was set back mustn't keep a figure from being asked for.
  return since >= REFRESH_MS[kind] || since < 0;
}

/** Whether a figure has a good answer young enough to be served. */
function isServed(figure: Figure<unknown>, kind: Kind, at: number): boolean {
  if (figure.readAt === undefined) return false;
  const age = at - figure.readAt;
  // An answer from "later" than now is of no known age.
  return age >= 0 && age < STALE_MS[kind];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A figure as Birdeye gave it, if it is one: a finite number, at least `min`. */
const figureOf = (value: unknown, min = -Infinity): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= min
    ? value
    : null;

/**
 * The 24-hour figures of a good answer: `{ success: true, data: {
 * priceChangePercent, volumeUSD } }`. A figure that isn't one is null.
 */
function dayOf(body: unknown): DayFigures | "bad_answer" {
  if (!isRecord(body) || body.success !== true || !isRecord(body.data))
    return "bad_answer";
  return {
    change24hPct: figureOf(body.data.priceChangePercent),
    volume24hUsd: figureOf(body.data.volumeUSD, 0),
  };
}

/**
 * The 7-day line of a good answer: `{ success: true, data: { items: [{
 * unixTime, value }, …] } }`. The good points in order of time, one per
 * time, the newest 42; null for fewer than 2.
 */
function lineOf(body: unknown): { line: number[] | null } | "bad_answer" {
  if (
    !isRecord(body) ||
    body.success !== true ||
    !isRecord(body.data) ||
    !Array.isArray(body.data.items)
  )
    return "bad_answer";
  const points: Array<{ time: number; price: number }> = [];
  for (const item of body.data.items) {
    if (!isRecord(item)) continue;
    const time = item.unixTime;
    const price = item.value;
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0)
      continue;
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0)
      continue;
    points.push({ time, price });
  }
  points.sort((a, b) => a.time - b.time);
  const line = points
    .filter((point, i) => i === 0 || point.time !== points[i - 1].time)
    .slice(-SPARK_7D_POINTS)
    .map((point) => point.price);
  return { line: line.length >= 2 ? line : null };
}

/** Whether `error` is the request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** One request to Birdeye: its answer's body, or why there is none. Never throws. */
async function askBirdeye(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<{ body: unknown } | Failure> {
  try {
    const response = await fetchImpl(url, {
      headers: {
        "X-API-KEY": apiKey,
        "x-chain": "solana",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(TRENDS_TIMEOUT_MS),
      cache: "no-store",
      // A redirect would carry the key to wherever it points.
      redirect: "error",
    });
    if (!response.ok) {
      // Unread, the answer would keep its connection busy.
      void response.body?.cancel().catch(() => {});
      return `http_${response.status}`;
    }
    return { body: await response.json() };
  } catch (error) {
    if (timedOut(error)) return "timeout";
    // No answer at all, or one that isn't JSON.
    return error instanceof SyntaxError ? "bad_answer" : "unreachable";
  }
}

/** A figure the pass may ask for, and where it stands in the order. */
type Candidate = {
  mint: string;
  kind: Kind;
  kept: Kept;
  /** It stopped a pass since it was last asked for: it waits behind the others. */
  stalled: boolean;
  /** Within the stalled ones or the others, the lowest goes first. */
  rank: number;
};

/** Whether `a` is asked for before `b`. Equal ones keep the order they were found in. */
const goesBefore = (a: Candidate, b: Candidate): boolean =>
  a.stalled !== b.stalled ? !a.stalled : a.rank < b.rank;

/**
 * The live tokens' trends for this server (see above). `apiKey` is
 * Birdeye's (BIRDEYE_API_KEY), `chart` the cluster's chart source.
 */
export function createMarketTrends(options: {
  apiKey: string;
  /** Where the cluster's charts come from: nothing is fetched unless it is Birdeye. */
  chart: ChartSource;
  /** The server's one way to Birdeye (birdeye-gate.ts). */
  gate: BirdeyeGate;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Default: the wall clock. */
  now?: () => number;
  /** Runs a pass with nobody waiting for it. Default: at once. */
  inBackground?: (pass: () => Promise<void>) => void;
}): MarketTrends {
  const { apiKey, gate } = options;
  if (!apiKey || options.chart !== "birdeye")
    return { trends: () => new Map() };
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const inBackground =
    options.inBackground ??
    ((pass: () => Promise<void>) => {
      void pass();
    });
  /** By mint, in the order first asked about. */
  const kept = new Map<string, Kept>();
  /** Whether a pass runs. */
  let passing = false;
  /** When the last pass that stopped on a failure stopped. */
  let stoppedAt: number | undefined;

  /** The figure the pass asks for next: due, not yet asked for in this pass, first in the order. */
  function nextDue(
    at: number,
    asked: ReadonlySet<string>
  ): Candidate | undefined {
    let next: Candidate | undefined;
    for (const [mint, one] of kept)
      for (const kind of KINDS) {
        const figure = one[kind];
        if (asked.has(`${kind} ${mint}`) || !isDue(figure, kind, at)) continue;
        const stalled = figure.stalledAt !== undefined;
        const candidate: Candidate = {
          mint,
          kind,
          kept: one,
          stalled,
          // Nothing to show first, in the order first asked about; then the
          // oldest. Those a failure stopped a pass at go last, the earliest
          // stopped first.
          rank: stalled
            ? figure.stalledAt!
            : isServed(figure, kind, at)
              ? figure.readAt!
              : -Infinity,
        };
        if (!next || goesBefore(candidate, next)) next = candidate;
      }
    return next;
  }

  /** Whether any figure kept is due. */
  function anyDue(at: number): boolean {
    for (const one of kept.values())
      for (const kind of KINDS) if (isDue(one[kind], kind, at)) return true;
    return false;
  }

  /** One figure of one token from Birdeye, or why there is none. Never throws. */
  async function ask(
    kind: Kind,
    mint: string,
    at: number
  ): Promise<
    | { kind: "day"; value: DayFigures }
    | { kind: "line"; value: number[] | null }
    | Failure
  > {
    const address = encodeURIComponent(mint);
    const seconds = Math.floor(at / 1000);
    const url =
      kind === "day"
        ? `${BIRDEYE_TREND_DAY_URL}?address=${address}&type=24h`
        : `${BIRDEYE_TREND_LINE_URL}?address=${address}&address_type=token&type=4H&time_from=${seconds - SPARK_7D_SECONDS}&time_to=${seconds}`;
    const answer = await askBirdeye(url, apiKey, fetchImpl);
    if (typeof answer === "string") return answer;
    if (kind === "day") {
      const day = dayOf(answer.body);
      return day === "bad_answer" ? day : { kind, value: day };
    }
    const line = lineOf(answer.body);
    return line === "bad_answer" ? line : { kind, value: line.line };
  }

  /** Asks for the due figures, one by one, until none is left or a failure stops it. */
  async function pass(): Promise<void> {
    /** The figures asked for in this pass. */
    const asked = new Set<string>();
    /** The failures logged in this pass. */
    const logged = new Set<Failure>();
    for (;;) {
      const next = nextDue(now(), asked);
      if (!next) return;
      const { mint, kind, kept: one } = next;
      asked.add(`${kind} ${mint}`);
      const { startedAt, answer } = await gate.run(async () => {
        const startedAt = now();
        return { startedAt, answer: await ask(kind, mint, startedAt) };
      });
      if (typeof answer === "string" && !logged.has(answer)) {
        logged.add(answer);
        console.error(`[market] trends: ${answer}`);
      }
      // Forgotten while it was asked for: nothing is kept for it.
      const still = kept.get(mint) === one;
      if (typeof answer === "string" && stopsThePass(answer)) {
        if (still) one[kind].stalledAt = startedAt;
        stoppedAt = now();
        return;
      }
      if (!still) continue;
      if (typeof answer === "string") {
        one[kind].triedAt = startedAt;
        one[kind].stalledAt = undefined;
      } else if (answer.kind === "day")
        one.day = {
          value: answer.value,
          readAt: startedAt,
          triedAt: startedAt,
        };
      else
        one.line = {
          value: answer.value,
          readAt: startedAt,
          triedAt: startedAt,
        };
    }
  }

  /** Starts a pass behind the answer, if none runs, none stopped within the last minute, and a figure is due. */
  function startPass(at: number) {
    if (passing) return;
    if (stoppedAt !== undefined) {
      const since = at - stoppedAt;
      // A clock that was set back mustn't hold the passes off.
      if (since >= 0 && since < TRENDS_RETRY_MS) return;
    }
    if (!anyDue(at)) return;
    passing = true;
    try {
      inBackground(async () => {
        try {
          await pass();
        } catch {
          // Nothing in a pass throws: should something all the same, it
          // counts as a failure that stopped it.
          stoppedAt = now();
          console.error("[market] trends: failed");
        } finally {
          passing = false;
        }
      });
    } catch {
      passing = false;
      console.error("[market] trends: not_started");
    }
  }

  return {
    trends(mints) {
      const at = now();
      /** The mints this answer names, once each. */
      const named = new Set<string>();
      for (const mint of Array.isArray(mints) ? mints : []) {
        if (typeof mint !== "string" || named.has(mint)) continue;
        const one = kept.get(mint);
        if (one) one.askedAt = at;
        // What isn't a mint is never asked for.
        else if (isAddress(mint))
          kept.set(mint, { askedAt: at, day: {}, line: {} });
        else continue;
        named.add(mint);
      }
      for (const [mint, one] of kept)
        if (at - one.askedAt >= TRENDS_FORGET_MS) kept.delete(mint);
      const found = new Map<string, MarketTrend>();
      for (const mint of named) {
        const one = kept.get(mint)!;
        const day = isServed(one.day, "day", at) ? one.day.value : undefined;
        const line = isServed(one.line, "line", at) ? one.line.value : null;
        const trend: MarketTrend = {
          change24hPct: day?.change24hPct ?? null,
          volume24hUsd: day?.volume24hUsd ?? null,
          // A copy: what is kept is nobody else's to change.
          spark7d: line ? [...line] : null,
        };
        if (
          trend.change24hPct !== null ||
          trend.volume24hUsd !== null ||
          trend.spark7d !== null
        )
          found.set(mint, trend);
      }
      startPass(at);
      return found;
    },
  };
}
