import "server-only";
import {
  lamportsToSol,
  lamportsToUsd,
  priceSol,
  priceUsd,
} from "../market/numbers";
import type {
  ChartSource,
  MarketAmount,
  MarketErrorCode,
  MarketErrorPayload,
  MarketPull,
  MarketToken,
  MarketTokenPayload,
  MarketTokensPayload,
  SolUsdRate,
} from "../market/types";
import type { MarketSnapshot, TokenMarket } from "./market-chain";
import type { StoredTokenEvent } from "./token-events-types";

/**
 * GET /api/market/tokens and GET /api/market/tokens/<number> (the route
 * files pass the real dependencies; tests pass their own).
 *
 * - Public and read-only, for anyone, signed in or not: they answer what
 *   the chain shows everybody about the live tokens, and one figure that is
 *   Bench's own and public as well: how many people a token's owner is
 *   connected with (docs/README__Bench.md, Trade). No session is read, and
 *   nothing is taken from the request but the token's number in the second
 *   route's path. No answer names a token's owner, by wallet or otherwise.
 * - Both answer from the one snapshot the server keeps (market-runtime.ts),
 *   so the chain is read as often with a thousand visitors as with one.
 * - tokens: `{ readAt, solUsd, chart, tokens }`, every live token by number.
 * - tokens/<number>: `{ readAt, solUsd, chart, token, pullHistory }`. The
 *   number is digits only, else 400 `bad_request`; no live token with that
 *   number: 404 `not_found`.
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
function rateOf(solUsd: SolUsdRate | null): SolUsdRate | null {
  if (!solUsd || !Number.isFinite(solUsd.usd) || solUsd.usd <= 0) return null;
  return { usd: solUsd.usd, asOf: solUsd.asOf, stale: solUsd.stale };
}

/** An amount of lamports as the routes answer it; in dollars only with a rate. */
function amount(lamports: bigint, solUsd: SolUsdRate | null): MarketAmount {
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
};

/**
 * One token's numbers as the routes answer them, written out field by
 * field: whatever else a snapshot's token comes to hold doesn't follow.
 */
function tokenOf(
  token: TokenMarket,
  { solUsd, connections, confirmed }: Extras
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
    marketCap: amount(token.marketCapLamports, solUsd),
    trustedWith: amount(token.trustedWithLamports, solUsd),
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
  };
}

/**
 * The snapshot, the rate and what the token directory knows, then
 * `answer`'s response. The rate and the directory are asked while the
 * snapshot is read. A rate that can't be had only takes the dollars away,
 * and a directory that can't be asked only the counts and the
 * confirmations, never the answer.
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
    if (snapshot)
      return await answer(snapshot, {
        solUsd: rateOf(solUsd),
        chart: deps.chart(),
        // Whatever isn't what it should be is nothing.
        connections: connections instanceof Map ? connections : null,
        confirmed: confirmed instanceof Set ? confirmed : null,
      });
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

export type MarketTokenDependencies = MarketHandlerDependencies & {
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
    if (!token)
      return errorResponse(404, "not_found", "No live token has this number");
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
    const body: MarketTokenPayload = {
      readAt: snapshot.readAt,
      solUsd,
      chart,
      token: tokenOf(token, extras),
      holders: countOf(await holding),
      pullHistory,
    };
    return Response.json(body, { headers: CACHED });
  });
}
