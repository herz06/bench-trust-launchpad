/**
 * What Bench's market routes answer (app/lib/server/market-handlers.ts):
 *
 *   GET /api/market/tokens          → MarketTokensPayload
 *   GET /api/market/tokens/<number> → MarketTokenPayload
 *
 * Every figure comes in dollars and in SOL. The SOL figures are read from
 * the chain. The dollar figures are those at the SOL/USD rate in the same
 * answer, and null whenever there is no rate: nothing is ever shown as
 * dollars that isn't. `readAt` says when the server read the SOL figures
 * from the chain.
 *
 * Amounts travel as decimal strings (JSON has no big integers), written out
 * in full, never with an exponent. Types only, so the browser imports them
 * (app/lib/hooks/use-market.ts). No server-only code.
 */

/** Where a cluster's token charts come from: Birdeye's embedded widget (birdeye-chart.ts), or nowhere. */
export type ChartSource = "none" | "birdeye";

/** The SOL/USD rate the dollar figures of an answer were worked out with. */
export type SolUsdRate = {
  /** Dollars per SOL. */
  usd: number;
  /** Unix time, in seconds, of the rate as its source gives it. */
  asOf: number;
  /** The source didn't answer when it was last asked: this is the last rate it gave before. */
  stale: boolean;
};

/** A token's price per whole token. */
export type MarketPrice = {
  /** In dollars, with six significant digits; null without a rate. */
  usd: string | null;
  /** In SOL, rounded down to 15 decimal places. */
  sol: string;
};

/** An amount of SOL. */
export type MarketAmount = {
  /** In dollars, with six significant digits; null without a rate. */
  usd: string | null;
  /** In SOL, with all nine decimal places. */
  sol: string;
  lamports: string;
};

/** One live token's numbers, as the chain had them when the server last read it. */
export type MarketToken = {
  /** The token's number: the n in "TT n". */
  number: number;
  mint: string;
  /** The token's DAMM v2 pool. */
  pool: string;
  price: MarketPrice;
  /** The price times the fixed supply of 21,000,000 tokens. */
  marketCap: MarketAmount;
  /** "Trusted with": the SOL in the owner's position, which a pull would pay them. */
  trustedWith: MarketAmount;
  /** The owner's pulls so far. */
  pulls: number;
  /** Unix time, in seconds, of the last pull; null before the first. */
  lastPullAt: number | null;
  /** The last pull's restart is still owed, so the owner can't pull again yet. */
  restartPending: boolean;
  /**
   * The price is the pool's minimum. Nobody can sell there: at its minimum
   * the pool has no SOL to pay a seller with. A page must say so.
   */
  atMinimum: boolean;
};

/** What `GET /api/market/tokens` answers: every live token, by number. */
export type MarketTokensPayload = {
  /**
   * Unix time, in seconds, when the server read the tokens' numbers from the
   * chain: a few seconds ago, and up to a minute while the chain can't be
   * read.
   */
  readAt: number;
  solUsd: SolUsdRate | null;
  chart: ChartSource;
  tokens: MarketToken[];
};

/** What `GET /api/market/tokens/<number>` answers. */
export type MarketTokenPayload = {
  /** As in `MarketTokensPayload`. */
  readAt: number;
  solUsd: SolUsdRate | null;
  chart: ChartSource;
  token: MarketToken;
};

/**
 * Why a market route gave no numbers:
 * - `bad_request` (400): the path doesn't name a token by its number;
 * - `not_found` (404): no live token has that number;
 * - `unavailable` (503): the server couldn't read the chain, and holds
 *   nothing recent enough to answer with.
 */
export type MarketErrorCode = "bad_request" | "not_found" | "unavailable";

/** What a market route answers instead, as every Bench route does. */
export type MarketErrorPayload = {
  error: { code: MarketErrorCode; message: string };
};
