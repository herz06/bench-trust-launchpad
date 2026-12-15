import "server-only";
import {
  lamportsToSol,
  lamportsToUsd,
  priceSol,
  priceUsd,
} from "../market/numbers";
import {
  projectedOpening,
  salePhaseOf,
  saleStartingMarketCap,
} from "../market/sale";
import type {
  ChartSource,
  MarketAmount,
  MarketErrorCode,
  MarketErrorPayload,
  MarketLiveTokenPayload,
  MarketPull,
  MarketSale,
  MarketSaleTokenPayload,
  MarketToken,
  MarketTokensPayload,
  MarketTrend,
  SolUsdRate,
} from "../market/types";
import type { MarketSnapshot, TokenMarket } from "./market-chain";
import { SPARK_7D_POINTS } from "./market-trends";
import type { SaleFiguresRead, SaleTemplate } from "./sale-book";
import type { StoredTokenEvent } from "./token-events-types";

/**
 * GET /api/market/tokens and GET /api/market/tokens/<number> (the route
 * files pass the real dependencies; tests pass their own).
 *
 * - Public and read-only, for anyone, signed in or not: they answer what
 *   the chain shows everybody about the tokens, and one figure that is
 *   Bench's own and public as well: how many people a token's owner is
 *   connected with (docs/README__Bench.md, Trade). No session is read, and
 *   nothing is taken from the request but the token's number in the second
 *   route's path. No answer names a token's owner, by wallet or otherwise.
 * - Both answer from the one snapshot the server keeps (market-runtime.ts),
 *   so the chain is read as often with a thousand visitors as with one.
 * - tokens: `{ readAt, solUsd, chart, tokens }`, every live token by number.
 * - tokens/<number>, for a live token: `{ readAt, solUsd, chart, token,
 *   sale: null, holders, pullHistory }`. The number is digits only, else
 *   400 `bad_request`.
 * - tokens/<number>, for a token whose trusted sale runs: `{ readAt, stale,
 *   solUsd, chart, token: null, sale, holders: null, pullHistory: null }`
 *   (below: a token's trusted sale).
 * - A number that no token on the chain has: 404 `not_found`, and nothing
 *   is read for it. Which numbers there are is what the server's list of
 *   every token says, which is read once a minute whoever asks: a token
 *   opened since is not found until then.
 * - `chart` is where the cluster's charts come from; for a token launched
 *   moments ago it is "soon" until GeckoTerminal has its first candle
 *   (first-candles.ts).
 * - `holders` is how many wallets hold the token, read from the chain when
 *   a page asks and kept for everyone (holders-book.ts); null while it
 *   can't be told soon enough. The numbers never wait long for it.
 * - `pullHistory` is the token's newest pulls as Bench has stored them
 *   (token-events.ts): a pull is listed, not drawn on the chart. If the
 *   database can't be read it is null, and the numbers are answered all the
 *   same. If the chain counts more pulls than are stored, the route has the
 *   token's new events read once the answer is out.
 * - Without a snapshot that is recent enough: 503 `unavailable`.
 * - Every figure comes in SOL and in dollars at `solUsd`'s rate. Without a
 *   rate, `solUsd` and every `usd` are null: nothing is ever shown as
 *   dollars that isn't. Amounts are decimal strings
 *   (app/lib/market/types.ts).
 * - A token's `connections` is null where Bench can't tell: its owner isn't
 *   confirmed, or the database can't be read (token-directory.ts). And its
 *   `ownerConfirmed` is false then: no page puts a person to that token.
 *   The chain's numbers are answered all the same.
 * - A live token's `trend` is its last 24 hours and its 7-day line from
 *   GeckoTerminal, as the server keeps them (market-trends.ts): null where
 *   there is none (devnet, no key, not read yet, or too old), and any one
 *   figure of it null where GeckoTerminal has none. The answer never waits
 *   for GeckoTerminal, and trends that can't be had only take themselves
 *   away.
 *
 * A token's trusted sale (docs/creator-withdrawal-model.md: Template,
 * Transparency; Presale and launch; Closing the trusted sale):
 * - `sale` is the sale as the token's own state has it, read again when a
 *   page asks and kept for everyone (market-runtime.ts: every listed sale's
 *   state in one read): what is committed, how many depositors hold a
 *   deposit, and when the owner closed it. Nothing of it comes from the
 *   list but the token's number and its mint. `readAt` is when those
 *   figures were read, and `stale` says that the read after them failed:
 *   they are the last that could be read, at most a minute old.
 * - `phase` is where the sale stands now (app/lib/market/sale.ts:
 *   salePhaseOf): "open", "closed" while the launch is on its way, and
 *   "lapsed" once a close is 7 days old without a launch, which is open
 *   again.
 * - `startingMarketCap` is the launch template's, from Bench's DLMM Pro
 *   settings, and `projected` what the launch would open at with what is
 *   committed now: the opening market cap and the tokens the sale would buy
 *   (app/lib/market/sale.ts: projectedOpening). Both are on DLMM Pro's
 *   curve, and the starting market cap is the one its price grid snaps M0
 *   to, where a token really starts (saleStartingMarketCap: 100.017 SOL for
 *   100 SOL). Both are null while nothing can launch (sale-book.ts:
 *   SaleTemplate), and nothing is projected. The sale's own figures are
 *   answered all the same.
 * - `ownerConfirmed` says whether the wallet the token's state names
 *   belongs to the member whose token number this is (market-runtime.ts,
 *   trader-numbers.ts), as it does for a live token. False where they don't
 *   agree or the database can't be read: the chain's figures are answered
 *   all the same.
 * - While the sale's figures, or the program's settings, can't be read at
 *   all: 503 `unavailable`.
 * - A token that launched since the server last read its list isn't among
 *   the live tokens yet. Its state says that it is live, and its sale is
 *   still answered, as "closed" with `launched`: the launch has happened,
 *   its numbers are on their way, and nothing moves in the sale. The first
 *   read of the sales' figures that shows the launch has the list read
 *   again with the next answer (market-runtime.ts); without one, it is read
 *   within a minute.
 *
 * Errors answer `{ error: { code, message } }`. A request that is answered
 * or refused isn't logged: these routes are open to everyone, and a chain or
 * a rate that can't be read is logged where it is read, once per read
 * (market-runtime.ts, sol-usd.ts). Only what shouldn't happen at all is
 * logged here, as a fixed line.
 */

/** The server's snapshot, with the unix time, in seconds, when its read began. */
export type ReadSnapshot = MarketSnapshot & { readAt: number };

export type MarketHandlerDependencies = {
  /** The server's snapshot of every live token; null if it has none that is recent enough. */
  snapshot(): Promise<ReadSnapshot | null>;
  /** The SOL/USD rate; null if there is none. */
  solUsd(): Promise<SolUsdRate | null>;
  /** Where this cluster's charts come from. */
  chart(): ChartSource;
  /**
   * By a live token's number: how many people its owner is connected with
   * (token-directory.ts); null if no count can be told. It may reject: the
   * numbers are answered without the counts then.
   */
  connections(): Promise<ReadonlyMap<number, number> | null>;
  /**
   * The numbers of the live tokens whose owner is confirmed
   * (token-directory.ts); null if that can't be told. It may reject: no
   * token counts as confirmed then.
   */
  confirmedOwners(): Promise<ReadonlySet<number> | null>;
  /**
   * By mint, for the snapshot's live tokens: their last 24 hours and their
   * 7-day line from GeckoTerminal, as the server keeps them
   * (market-trends.ts); a mint without any is missing. Answered from what is
   * kept, so it never waits for GeckoTerminal. It may reject: no token has a
   * trend then. `launches` says when each of them launched, by mint, in
   * unix seconds: a new token's figures are asked for more often.
   */
  trends(
    mints: readonly string[],
    launches: ReadonlyMap<string, number>
  ): Promise<ReadonlyMap<string, MarketTrend>>;
};

/**
 * How long a browser or a CDN may keep an answer, in seconds: as long as the
 * server itself keeps its numbers before it reads them again.
 */
export const MARKET_MAX_AGE_SECONDS = 5;

const CACHED = {
  "cache-control": `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

/** The rate as the routes answer it, if it is one: dollars per SOL, a positive number. */
export function rateOf(solUsd: SolUsdRate | null): SolUsdRate | null {
  if (!solUsd || !Number.isFinite(solUsd.usd) || solUsd.usd <= 0) return null;
  return { usd: solUsd.usd, asOf: solUsd.asOf, stale: solUsd.stale };
}

/** An amount of lamports as the routes answer it; in dollars only with a rate. */
export function amountOf(
  lamports: bigint,
  solUsd: SolUsdRate | null
): MarketAmount {
  return {
    usd: solUsd ? lamportsToUsd(lamports, solUsd.usd) : null,
    sol: lamportsToSol(lamports),
    lamports: lamports.toString(),
  };
}

/** What an answer is made from besides the snapshot. */
type Extras = {
  solUsd: SolUsdRate | null;
  chart: ChartSource;
  /** By token number: how many people its owner is connected with. */
  connections: ReadonlyMap<number, number> | null;
  /** The numbers of the tokens whose owner is confirmed. */
  confirmed: ReadonlySet<number> | null;
  /** By mint: GeckoTerminal's figures for the live tokens, as the trends source gave them. */
  trends: ReadonlyMap<string, unknown> | null;
};

/** A figure as the routes answer it: a finite number, at least `min`; or nothing. */
const figureOf = (value: unknown, min = -Infinity): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= min
    ? value
    : null;

/** A price of a 7-day line: a finite number above 0. */
const isLinePrice = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value > 0;

/**
 * A token's trend as the routes answer it, written out field by field: a
 * figure that isn't one is null, a line is 2 to 42 prices above 0 or none,
 * and a trend without any figure is none.
 */
function trendOf(trend: unknown): MarketTrend | null {
  if (typeof trend !== "object" || trend === null) return null;
  const { change24hPct, volume24hUsd, spark7d } = trend as Record<
    keyof MarketTrend,
    unknown
  >;
  const answer: MarketTrend = {
    change24hPct: figureOf(change24hPct),
    volume24hUsd: figureOf(volume24hUsd, 0),
    spark7d:
      Array.isArray(spark7d) &&
      spark7d.length >= 2 &&
      spark7d.length <= SPARK_7D_POINTS &&
      spark7d.every(isLinePrice)
        ? [...spark7d]
        : null,
  };
  return answer.change24hPct === null &&
    answer.volume24hUsd === null &&
    answer.spark7d === null
    ? null
    : answer;
}

/**
 * One token's numbers as the routes answer them, written out field by
 * field: whatever else a snapshot's token comes to hold doesn't follow.
 */
function tokenOf(
  token: TokenMarket,
  { solUsd, connections, confirmed, trends }: Extras
): MarketToken {
  const count = connections?.get(token.number);
  return {
    number: token.number,
    mint: token.mint,
    pool: token.pool,
    price: {
      usd: solUsd ? priceUsd(token.sqrtPrice, solUsd.usd) : null,
      sol: priceSol(token.sqrtPrice),
    },
    marketCap: amountOf(token.marketCapLamports, solUsd),
    trustedWith: amountOf(token.trustedWithLamports, solUsd),
    launchedAt: token.launchedAt,
    ownerConfirmed: confirmed?.has(token.number) === true,
    presaleTokens: token.presaleTokens.toString(),
    connections:
      typeof count === "number" && Number.isSafeInteger(count) && count >= 0
        ? count
        : null,
    pulls: token.pulls,
    lastPullAt: token.lastPullAt,
    restartPending: token.restartPending,
    atMinimum: token.atMinimum,
    trend: trendOf(trends?.get(token.mint)),
  };
}

/**
 * The snapshot, the rate, what the token directory knows and the live
 * tokens' trends, then `answer`'s response. The rate and the directory are
 * asked while the snapshot is read, the trends once it names the live
 * tokens: they are what the server keeps, and nothing waits for CoinGecko. A
 * rate that can't be had only takes the dollars away, a directory that
 * can't be asked only the counts and the confirmations, and trends that
 * can't be had only the trends, never the answer.
 */
async function respond(
  deps: MarketHandlerDependencies,
  what: "tokens" | "token",
  answer: (
    snapshot: ReadSnapshot,
    extras: Extras
  ) => Response | Promise<Response>
): Promise<Response> {
  try {
    const [snapshot, solUsd, connections, confirmed] = await Promise.all([
      deps.snapshot(),
      Promise.resolve()
        .then(() => deps.solUsd())
        .catch(() => null),
      Promise.resolve()
        .then(() => deps.connections())
        .catch(() => null),
      Promise.resolve()
        .then(() => deps.confirmedOwners())
        .catch(() => null),
    ]);
    if (snapshot) {
      const trends = await Promise.resolve()
        .then(() =>
          deps.trends(
            snapshot.tokens.map((token) => token.mint),
            new Map(
              snapshot.tokens.map((token) => [token.mint, token.launchedAt])
            )
          )
        )
        .catch(() => null);
      return await answer(snapshot, {
        solUsd: rateOf(solUsd),
        chart: deps.chart(),
        // Whatever isn't what it should be is nothing.
        connections: connections instanceof Map ? connections : null,
        confirmed: confirmed instanceof Set ? confirmed : null,
        trends: trends instanceof Map ? trends : null,
      });
    }
  } catch {
    // The server's settings, most likely: nothing a visitor did.
    console.error(`[market] ${what} failed`);
  }
  return errorResponse(
    503,
    "unavailable",
    "Market data isn't available right now"
  );
}

/** GET /api/market/tokens (see above). */
export function handleMarketTokens(
  deps: MarketHandlerDependencies
): Promise<Response> {
  return respond(deps, "tokens", (snapshot, extras) => {
    const body: MarketTokensPayload = {
      readAt: snapshot.readAt,
      solUsd: extras.solUsd,
      chart: extras.chart,
      tokens: snapshot.tokens.map((token) => tokenOf(token, extras)),
    };
    return Response.json(body, { headers: CACHED });
  });
}

/** A count as the routes answer it: a whole number from 0, or nothing. */
const countOf = (count: unknown): number | null =>
  typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? count
    : null;

/** A token's number as a path names it: digits, and nothing else. */
const TOKEN_NUMBER = /^[0-9]+$/;

/** A token whose trusted sale runs, as a handler knows it: nothing of its owner. */
export type SaleToken = { number: number; mint: string };

/**
 * What the routes ask about a token whose trusted sale runs
 * (market-runtime.ts). A sale is asked for by its token's number, as the
 * path names it: the server's list names each token's owner by wallet, and
 * that stays with the server. No handler is given it.
 */
export type MarketSaleDependencies = {
  /**
   * The token with this number whose trusted sale the server's list has as
   * not live: its number and its mint. Null if the list has no such token.
   * The number is compared as text, so "007" is nobody's. It asks the
   * chain nothing: the list is read once a minute, whoever asks.
   */
  listedSale(number: string): Promise<SaleToken | null>;
  /**
   * That sale's figures as its token's state has them (sale-book.ts); null
   * while they can't be read, and for a number the list has no sale for.
   */
  saleFigures(number: string): Promise<SaleFiguresRead | null>;
};

export type MarketTokenDependencies = MarketHandlerDependencies &
  MarketSaleDependencies & {
    /**
     * The token's newest stored pulls, oldest first, and how many of its
     * pulls are stored in all (token-events-store.ts). It may reject: the
     * numbers are answered without the pulls then.
     */
    storedPulls(
      mint: string
    ): Promise<{ pulls: readonly StoredTokenEvent[]; stored: number }>;
    /**
     * Has the token's new events read into the database once the answer is
     * out (market-runtime.ts). Never throws, and nothing waits for it.
     */
    readBehind(mint: string): void;
    /**
     * How many wallets hold the token (market-runtime.ts, holders-book.ts);
     * null if that can't be told soon enough. It may reject: the numbers are
     * answered without the count then.
     */
    holders(token: TokenMarket): Promise<number | null>;
    /**
     * Whether GeckoTerminal has a new token's first candle, or the token is
     * older than that takes (first-candles.ts). Asked only where the charts
     * are GeckoTerminal's. It answers from what is known, so nothing waits
     * for it; should it throw, the chart counts as there.
     */
    chartReady(token: Pick<TokenMarket, "pool" | "launchedAt">): boolean;
    /**
     * The launch template as Bench's DLMM Pro settings have it
     * (sale-book.ts): its starting market cap, null while they hold no
     * template.
     * Null while the settings can't be read.
     */
    template(): Promise<SaleTemplate | null>;
    /**
     * Whether Bench has confirmed who owns that sale's token: the wallet
     * its state names is the wallet of the member whose token number this
     * is (market-runtime.ts, trader-numbers.ts). It names nobody. It may
     * reject: the owner isn't confirmed then.
     */
    saleOwnerConfirmed(number: string): Promise<boolean>;
    /** The time, in milliseconds: a close lapses by the clock. Default: the wall clock. */
    now?: () => number;
  };

/** A lamport amount of a past moment as the routes answer it; null where it isn't on record. */
const past = (lamports: bigint | null) =>
  lamports === null
    ? null
    : { sol: lamportsToSol(lamports), lamports: lamports.toString() };

/**
 * A token's stored pulls as the route lists them. One stored without the
 * program's event is listed too, without a number or amounts: it happened.
 */
function pullsOf(pulls: readonly StoredTokenEvent[]): MarketPull[] {
  return pulls
    .filter((event) => event.kind === "pulled")
    .map((event) => ({
      number: event.pullNumber,
      at: Number(event.blockTime),
      signature: event.signature,
      paid: past(event.paidLamports),
      kept: past(event.keptLamports),
      restartPending: event.restartPending,
    }));
}

/**
 * The starting market cap a template answer gives: its lamports, null
 * while nothing can launch, and undefined where what came is neither.
 */
function startingMarketCapOf(
  template: SaleTemplate | null
): bigint | null | undefined {
  if (typeof template !== "object" || template === null) return undefined;
  const { startingMarketCap } = template;
  return typeof startingMarketCap === "bigint" || startingMarketCap === null
    ? startingMarketCap
    : undefined;
}

/**
 * DLMM Pro's tick spacing a template answer gives with its starting market
 * cap: null where it gives none (nothing can launch), and undefined where
 * what came is no spacing.
 */
function dlmmTickSpacingOf(
  template: SaleTemplate | null
): number | null | undefined {
  if (typeof template !== "object" || template === null) return undefined;
  if (template.startingMarketCap === null) return null;
  const { dlmmTickSpacing } = template;
  return typeof dlmmTickSpacing === "number" ? dlmmTickSpacing : undefined;
}

/**
 * The answer for a number that no live token of the snapshot has: the
 * token's trusted sale, if the server's list has one under that number
 * (see above).
 */
async function saleResponse(
  number: string,
  deps: MarketTokenDependencies,
  { solUsd, chart }: Extras
): Promise<Response> {
  // What the list says, before anything is read: a number without a token
  // costs the chain nothing, however often it is asked for.
  const listed = await deps.listedSale(number);
  if (!listed)
    return errorResponse(404, "not_found", "No token has this number");
  const [figures, template, ownerConfirmed] = await Promise.all([
    deps.saleFigures(number),
    deps.template(),
    // Whose token it is comes from the database, the figures from the
    // chain: a database that can't be read only leaves the owner unconfirmed.
    Promise.resolve()
      .then(() => deps.saleOwnerConfirmed(number))
      .catch(() => false),
  ]);
  const startingMarketCap = startingMarketCapOf(template);
  const dlmmTickSpacing = dlmmTickSpacingOf(template);
  if (
    !figures ||
    startingMarketCap === undefined ||
    dlmmTickSpacing === undefined
  )
    return errorResponse(
      503,
      "unavailable",
      "The Trusted Sale can't be read right now"
    );
  const now = BigInt(Math.floor((deps.now ?? Date.now)() / 1000));
  const phase = salePhaseOf(figures, now);
  // Launched since the list was read: the token's numbers come once the
  // list has it as live. Until then its sale is over and nothing moves.
  const launched = phase === "live";
  // Without a template nothing can launch, and nothing is projected.
  const projected =
    startingMarketCap === null || dlmmTickSpacing === null
      ? null
      : projectedOpening(
          startingMarketCap,
          figures.presaleTotal,
          dlmmTickSpacing
        );
  // Written out field by field: whatever else the server knows of the
  // token, its owner's wallet first of all, doesn't follow.
  const sale: MarketSale = {
    number: listed.number,
    mint: listed.mint,
    phase: launched ? "closed" : phase,
    launched,
    committed: amountOf(figures.presaleTotal, solUsd),
    depositors: figures.depositors,
    // An open sale has no close: its state says 0.
    closedAt:
      phase === "open" || figures.closedAt <= 0n
        ? null
        : Number(figures.closedAt),
    startingMarketCap:
      startingMarketCap === null || dlmmTickSpacing === null
        ? null
        : amountOf(
            saleStartingMarketCap(startingMarketCap, dlmmTickSpacing),
            solUsd
          ),
    projected: projected && {
      marketCap: amountOf(projected.marketCapLamports, solUsd),
      tokens: projected.tokens.toString(),
    },
    ownerConfirmed: ownerConfirmed === true,
  };
  const body: MarketSaleTokenPayload = {
    readAt: figures.readAt,
    stale: figures.stale === true,
    solUsd,
    chart,
    token: null,
    sale,
    holders: null,
    pullHistory: null,
  };
  return Response.json(body, { headers: CACHED });
}

/**
 * Where a live token's chart comes from: as the cluster's, but `"soon"`
 * while the charts are GeckoTerminal's and it has no candle of the token
 * yet, right after its launch.
 */
function chartOf(
  token: TokenMarket,
  chart: ChartSource,
  deps: Pick<MarketTokenDependencies, "chartReady">
): ChartSource {
  if (chart !== "geckoterminal") return chart;
  try {
    return deps.chartReady(token) ? chart : "soon";
  } catch {
    return chart;
  }
}

/**
 * GET /api/market/tokens/<number> (see above). `number` is the path's last
 * segment as it came.
 */
export async function handleMarketToken(
  number: string,
  deps: MarketTokenDependencies
): Promise<Response> {
  if (typeof number !== "string" || !TOKEN_NUMBER.test(number))
    return errorResponse(400, "bad_request", "Name the token by its number");
  return respond(deps, "token", async (snapshot, extras) => {
    const { solUsd, chart } = extras;
    // Compared as text, so "007" and digits too many to be a number are
    // simply no token's number.
    const token = snapshot.tokens.find(
      (candidate) => candidate.number.toString() === number
    );
    // Not live: its trusted sale, if there is such a token.
    if (!token) return saleResponse(number, deps, extras);
    // Asked for while the pulls are read: neither waits for the other.
    const holding = Promise.resolve()
      .then(() => deps.holders(token))
      .catch(() => null);
    // The pulls come from the database, the numbers from the chain: a
    // database that can't be read takes only the list away.
    let pullHistory: MarketPull[] | null = null;
    try {
      const { pulls, stored } = await deps.storedPulls(token.mint);
      pullHistory = pullsOf(pulls);
      // The chain counts a pull that isn't stored: have it read. A pull is
      // stored once it is final, so this can take a few answers.
      if (stored < token.pulls) deps.readBehind(token.mint);
    } catch {
      // Logged where it is read, once per failed read (market-runtime.ts).
    }
    const body: MarketLiveTokenPayload = {
      readAt: snapshot.readAt,
      solUsd,
      chart: chartOf(token, chart, deps),
      token: tokenOf(token, extras),
      sale: null,
      holders: countOf(await holding),
      pullHistory,
    };
    return Response.json(body, { headers: CACHED });
  });
}
