import "server-only";
import { isAddress } from "@solana/kit";
import type { MarketTrend } from "../market/types";
import {
  askCoinGecko,
  COINGECKO_ONCHAIN_URL,
  failsEveryRequest,
  type CoinGeckoFailure,
} from "./coingecko";
import type { Cluster } from "./env";

/**
 * Each live token's last 24 hours and its 7-day line, from GeckoTerminal
 * through CoinGecko's on-chain API, with a key of CoinGecko's Analyst plan
 * (COINGECKO_API_KEY; since 2026-12-02). Until then they were Birdeye's,
 * which has none for a token whose pool is DLMM Pro's
 * (docs/docs-index.md, step 9, "Changed 2026-12-02"). A request is one
 * credit:
 *
 * - **The 24-hour figures** (`change24hPct`, `volume24hUsd`), once an hour
 *   per token: `GET /onchain/simple/networks/solana/token_price/<mint>`
 *   with the 24-hour change and volume. Where GeckoTerminal has neither
 *   for the token, they are asked for again 5 minutes later rather than an
 *   hour.
 * - **In a token's first hour** they are asked for every minute, so that
 *   they follow its opening trades, and 15 seconds later where
 *   GeckoTerminal had neither: it lists a new pool within a minute (decided
 *   2026-12-14; docs/docs-index.md, step 61).
 * - **The 7-day line** (`spark7d`): the closing prices of the token's
 *   4-hour candles of the last 7 days, in dollars, oldest first, at most
 *   42; once every 4 hours per token: `GET /onchain/networks/solana/
 *   tokens/<mint>/ohlcv/hour?aggregate=4`. A 4 hours without a trade
 *   between two with trades has the close before it; the line ends with
 *   the last candle that had a trade.
 * - **Over the pools GeckoTerminal picks for the token:** its most liquid,
 *   and where none is active any more, the one last traded in.
 * - **Mainnet only.** GeckoTerminal follows neither a local chain nor
 *   devnet: there, or without a key, nothing is fetched, and no token has
 *   figures.
 * - **An answer never waits for CoinGecko.** `trends` reads what is kept
 *   and nothing else. Where a figure of a token it is asked about is
 *   missing or due, it starts a refresh pass behind the answer, one at a
 *   time per process. So the first answer after the server starts has no
 *   figures, and the next ones fill in as the pass goes.
 * - **A pass** asks for the due figures one by one, each once the one
 *   before has been answered or has failed: those with nothing to show
 *   first, in the order their tokens were first asked about, then the
 *   oldest. It asks for each figure once at the most.
 * - **Where CoinGecko or the way there fails** (429, a refused key or
 *   access, 408, a status from 500, no answer within 10 seconds, no
 *   connection), the pass stops, and the next starts a minute later at the
 *   earliest, with what this one left. The figure it stopped at waits
 *   behind the others then, so that one which always fails can't keep the
 *   rest from being asked for.
 * - **A figure CoinGecko answers badly** (another status, or what isn't an
 *   answer) is asked for again when its interval comes round, as if it had
 *   answered.
 * - **A figure is served for a while after its refreshes failed:** the
 *   24-hour ones until they are 3 hours old, the line until it is 12 hours
 *   old. After that there is none, and the page shows "—".
 * - **What isn't a figure is none:** a change that isn't a finite number, a
 *   volume that isn't one from 0 (GeckoTerminal writes both as decimal
 *   numbers in strings); a candle without a time, without a finite closing
 *   price above 0, or older than 7 days. The points are put in order of
 *   time, one per time, the newest 42, and fewer than 2 are no line. A
 *   token with no figure at all has no trend.
 * - **Mints no longer asked about are forgotten,** once answers have gone on
 *   for 10 minutes without them; nothing is forgotten while nobody asks.
 *   What isn't a mint is never asked for.
 * - **The key goes into the requests' header and nowhere else.** A failure
 *   is logged as a code (`[market] trends: http_429`), each code once per
 *   pass; what CoinGecko or the network said about it is dropped, since it
 *   could repeat the key.
 *
 * In memory, so per server process: market-runtime.ts keeps one on
 * `globalThis`.
 */

/** How often a token's 24-hour figures are asked for: every hour. */
export const TRENDS_DAY_REFRESH_MS = 60 * 60_000;
/** How soon they are asked for again where GeckoTerminal had neither for the token: 5 minutes. */
export const TRENDS_DAY_EMPTY_REFRESH_MS = 5 * 60_000;
/** How long after its launch a token counts as new: an hour. */
export const TRENDS_NEW_TOKEN_MS = 60 * 60_000;
/** How often a new token's 24-hour figures are asked for: every minute. */
export const TRENDS_NEW_DAY_REFRESH_MS = 60_000;
/** How soon they are asked for again where GeckoTerminal had neither: 15 seconds. */
export const TRENDS_NEW_DAY_EMPTY_REFRESH_MS = 15_000;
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
/** The most points a 7-day line has: one every 4 hours. */
export const SPARK_7D_POINTS = 42;
/** The time a 7-day line spans, in seconds. */
export const SPARK_7D_SECONDS = 7 * 24 * 3_600;

/** The request for a token's 24-hour figures, from a pool no longer active too where no other has them. */
export const dayFiguresUrl = (mint: string) =>
  `${COINGECKO_ONCHAIN_URL}/simple/networks/solana/token_price/${encodeURIComponent(mint)}?include_24hr_price_change=true&include_24hr_vol=true&include_inactive_source=true`;

/** The request for a token's 7-day line: its newest 42 candles of 4 hours, in dollars, the gaps between trades filled. */
const lineUrl = (mint: string) =>
  `${COINGECKO_ONCHAIN_URL}/networks/solana/tokens/${encodeURIComponent(mint)}/ohlcv/hour?aggregate=4&limit=${SPARK_7D_POINTS}&currency=usd&include_empty_intervals=true&include_inactive_source=true`;

export type MarketTrends = {
  /**
   * By mint, for each of `mints` that has any: its figures as this server
   * last read them from GeckoTerminal (see above). Reads what is kept and
   * nothing else, so it never waits; where a figure is missing or due, it
   * starts a refresh pass behind the answer. Never throws.
   *
   * `launches` says when each launched, by mint, in unix seconds: a token
   * without one counts as launched long ago.
   */
  trends(
    mints: readonly string[],
    launches?: ReadonlyMap<string, number>
  ): ReadonlyMap<string, MarketTrend>;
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
   * When a failure last stopped a pass at it. Cleared once CoinGecko
   * answers it again, well or badly.
   */
  stalledAt?: number;
};

/** What is kept of one token. */
type Kept = {
  /** When an answer last named it. */
  askedAt: number;
  /** When it launched, as the last answer that named it had it, where it did. */
  launchedAt?: number;
  day: Figure<DayFigures>;
  line: Figure<number[] | null>;
};

/** Whether the last request for a token's 24-hour figures was answered, with neither of them. */
const answeredWithNone = (day: Figure<DayFigures>): boolean =>
  day.value !== undefined &&
  day.readAt === day.triedAt &&
  day.value.change24hPct === null &&
  day.value.volume24hUsd === null;

/** Whether a token launched within the last hour at `at`. */
const isNew = ({ launchedAt }: Kept, at: number): boolean =>
  // The chain's clock and this server's are a little apart: a launch may
  // look later than now. One from far "later" is of no known age.
  launchedAt !== undefined && Math.abs(at - launchedAt) < TRENDS_NEW_TOKEN_MS;

/**
 * How long after it was last asked for a token's figure is asked for again.
 * The 24-hour figures' interval is shorter while the last answer for them
 * had neither, and in the token's first hour.
 */
function intervalOf(one: Kept, kind: Kind, at: number): number {
  if (kind !== "day") return REFRESH_MS[kind];
  const none = answeredWithNone(one.day);
  if (isNew(one, at))
    return none ? TRENDS_NEW_DAY_EMPTY_REFRESH_MS : TRENDS_NEW_DAY_REFRESH_MS;
  return none ? TRENDS_DAY_EMPTY_REFRESH_MS : REFRESH_MS.day;
}

/** Whether a token's figure is due: never asked for, or last asked for its interval ago or longer. */
function isDue(one: Kept, kind: Kind, at: number): boolean {
  const { triedAt } = one[kind];
  if (triedAt === undefined) return true;
  const since = at - triedAt;
  // A clock that was set back mustn't keep a figure from being asked for.
  return since >= intervalOf(one, kind, at) || since < 0;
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

/** A decimal number in a string, as GeckoTerminal writes its figures: "-1.886", "313441016.145429". */
const DECIMAL = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?(e[-+]?[0-9]+)?$/i;

/** A figure as GeckoTerminal gave it, if it is one: a finite number, at least `min`, or such a number in a decimal string. */
function figureOf(value: unknown, min = -Infinity): number | null {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && DECIMAL.test(value)
        ? Number(value)
        : NaN;
  return Number.isFinite(number) && number >= min ? number : null;
}

/** What one of an answer's lists by address holds for `mint`: nothing where it isn't such a list or doesn't name the mint. */
const byMint = (list: unknown, mint: string): unknown =>
  isRecord(list) && Object.prototype.hasOwnProperty.call(list, mint)
    ? list[mint]
    : undefined;

/**
 * The 24-hour figures of `mint` in a good answer: `{ data: { attributes: {
 * h24_price_change_percentage: { <mint>: "-1.886" }, h24_volume_usd: {
 * <mint>: "313441016.14" }, … } } }`. A mint the answer doesn't name has
 * neither: GeckoTerminal doesn't know its token (yet). A figure that isn't
 * one is null.
 */
export function dayFiguresOf(
  body: unknown,
  mint: string
): DayFigures | "bad_answer" {
  if (
    !isRecord(body) ||
    !isRecord(body.data) ||
    !isRecord(body.data.attributes)
  )
    return "bad_answer";
  const { attributes } = body.data;
  return {
    change24hPct: figureOf(
      byMint(attributes.h24_price_change_percentage, mint)
    ),
    volume24hUsd: figureOf(byMint(attributes.h24_volume_usd, mint), 0),
  };
}

/**
 * The 7-day line of a good answer: `{ data: { attributes: { ohlcv_list: [[
 * time, open, high, low, close, volume], …] } } }`, newest first, the time
 * in seconds. The closes of the candles of the 7 days up to `seconds`, in
 * order of time, one per time, the newest 42; null for fewer than 2.
 */
function lineOf(
  body: unknown,
  seconds: number
): { line: number[] | null } | "bad_answer" {
  if (
    !isRecord(body) ||
    !isRecord(body.data) ||
    !isRecord(body.data.attributes) ||
    !Array.isArray(body.data.attributes.ohlcv_list)
  )
    return "bad_answer";
  const points: Array<{ time: number; price: number }> = [];
  for (const candle of body.data.attributes.ohlcv_list as unknown[]) {
    if (!Array.isArray(candle)) continue;
    const time: unknown = candle[0];
    const price: unknown = candle[4];
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0)
      continue;
    // Before the 7 days: a token last traded a while ago.
    if (time < seconds - SPARK_7D_SECONDS) continue;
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
 * CoinGecko's (COINGECKO_API_KEY), `cluster` the server's.
 */
export function createMarketTrends(options: {
  apiKey: string;
  /** The server's cluster: nothing is fetched unless it is mainnet. */
  cluster: Cluster;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Default: the wall clock. */
  now?: () => number;
  /** Runs a pass with nobody waiting for it. Default: at once. */
  inBackground?: (pass: () => Promise<void>) => void;
}): MarketTrends {
  const { apiKey } = options;
  if (!apiKey || options.cluster !== "mainnet")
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
        if (asked.has(`${kind} ${mint}`) || !isDue(one, kind, at)) continue;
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
      for (const kind of KINDS) if (isDue(one, kind, at)) return true;
    return false;
  }

  /** One figure of one token from CoinGecko, or why there is none. Never throws. */
  async function ask(
    kind: Kind,
    mint: string,
    at: number
  ): Promise<
    | { kind: "day"; value: DayFigures }
    | { kind: "line"; value: number[] | null }
    | CoinGeckoFailure
  > {
    if (kind === "day") {
      const answer = await askCoinGecko(dayFiguresUrl(mint), apiKey, fetchImpl);
      if (typeof answer === "string") return answer;
      const day = dayFiguresOf(answer.body, mint);
      return day === "bad_answer" ? day : { kind, value: day };
    }
    const answer = await askCoinGecko(lineUrl(mint), apiKey, fetchImpl);
    if (typeof answer === "string") return answer;
    const line = lineOf(answer.body, Math.floor(at / 1000));
    return line === "bad_answer" ? line : { kind, value: line.line };
  }

  /** Asks for the due figures, one by one, until none is left or a failure stops it. */
  async function pass(): Promise<void> {
    /** The figures asked for in this pass. */
    const asked = new Set<string>();
    /** The failures logged in this pass. */
    const logged = new Set<CoinGeckoFailure>();
    for (;;) {
      const next = nextDue(now(), asked);
      if (!next) return;
      const { mint, kind, kept: one } = next;
      asked.add(`${kind} ${mint}`);
      const startedAt = now();
      const answer = await ask(kind, mint, startedAt);
      if (typeof answer === "string" && !logged.has(answer)) {
        logged.add(answer);
        console.error(`[market] trends: ${answer}`);
      }
      // Forgotten while it was asked for: nothing is kept for it.
      const still = kept.get(mint) === one;
      if (typeof answer === "string" && failsEveryRequest(answer)) {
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
    trends(mints, launches) {
      const at = now();
      /** The mints this answer names, once each. */
      const named = new Set<string>();
      for (const mint of Array.isArray(mints) ? mints : []) {
        if (typeof mint !== "string" || named.has(mint)) continue;
        let one = kept.get(mint);
        if (!one) {
          // What isn't a mint is never asked for.
          if (!isAddress(mint)) continue;
          one = { askedAt: at, day: {}, line: {} };
          kept.set(mint, one);
        }
        one.askedAt = at;
        const launched = launches?.get(mint);
        one.launchedAt = launched === undefined ? undefined : launched * 1000;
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
