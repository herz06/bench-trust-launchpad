/**
 * What Bench's market routes answer (app/lib/server/market-handlers.ts):
 *
 *   GET /api/market/tokens                 → MarketTokensPayload
 *   GET /api/market/tokens/<number>        → MarketTokenPayload
 *   GET /api/market/tokens/<number>/trades → MarketTradesPayload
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
  /**
   * Unix time, in seconds, of the token's launch, by the program's clock:
   * since when it has been live.
   */
  launchedAt: number;
  /**
   * Whether Bench has confirmed who owns the token: the wallet its state
   * names on the chain belongs to the member whose token number this is
   * (app/lib/server/token-directory.ts). It names nobody. A page may put a
   * person to this token's number only where this is true: the lists of
   * people (app/lib/people/types.ts) go by number, and one that a page
   * still holds from before the token was live can't know better.
   */
  ownerConfirmed: boolean;
  /**
   * The tokens the trusted sale bought at the launch, in base units (6
   * decimals), written out in full: its share of the fixed supply is what a
   * token's page must show (docs/creator-withdrawal-model.md, Template,
   * Transparency).
   */
  presaleTokens: string;
  /**
   * How many people the token's owner is connected with; null while Bench
   * can't tell. The one figure here that isn't on the chain: who they are
   * stays private, how many they are is public (docs/README__Bench.md, Trade).
   */
  connections: number | null;
  /** The owner's pulls so far. */
  pulls: number;
  /** Unix time, in seconds, of the last pull; null before the first. */
  lastPullAt: number | null;
  /** The last pull's restart is still owed, so the owner can't pull again yet. */
  restartPending: boolean;
  /**
   * Nobody can sell right now: the price is the pool's minimum, or so close
   * above it that no sale would bring a lamport. The pool then has no SOL to
   * pay a seller with. A page must say so.
   */
  atMinimum: boolean;
};

/** An amount of SOL at a past moment. In SOL only: the dollar rate of that moment isn't kept. */
export type MarketPastAmount = {
  /** In SOL, with all nine decimal places. */
  sol: string;
  lamports: string;
};

/**
 * One pull of a token, as Bench's record of its own program has it
 * (app/lib/server/token-events.ts). A pull is listed, not drawn on the chart.
 *
 * Its number and its amounts are the program's own event's. Where Bench has
 * the pull without that event (the transaction's logs were cut off), they
 * are null: the pull happened, and what it paid isn't on record.
 */
export type MarketPull = {
  /** Which pull of the token it was, from 1. */
  number: number | null;
  /**
   * Unix time, in seconds, of the pull's block, as the node gives it. The
   * token's `lastPullAt` is the program's own clock in that block: for the
   * same pull the two can be a second apart.
   */
  at: number;
  /** The pull's transaction. */
  signature: string;
  /** What it paid into the owner's wallet. */
  paid: MarketPastAmount | null;
  /** What it left for the owner in the token's SOL vault, where their wallet couldn't take it. */
  kept: MarketPastAmount | null;
  /** Its restart was left to `reseed`. */
  restartPending: boolean | null;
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
  /**
   * How many wallets hold the token, read from the chain
   * (app/lib/server/holders-book.ts); null while that can't be told. The
   * token's own vaults and its pool aren't holders. Read again when the
   * token has traded, been pulled or paid out, and every five minutes
   * besides, so it can trail by that much.
   */
  holders: number | null;
  /**
   * The token's newest pulls, oldest first, at most 50 of them; null while
   * Bench's record of them can't be read. A pull is stored once it is
   * final, so for some seconds after one `token.pulls` (from the chain
   * itself) is ahead of this list.
   */
  pullHistory: MarketPull[] | null;
};

/**
 * One trade of a token, as the chain has it (app/lib/server/pool-trades.ts):
 * a swap on the token's pool that wasn't Bench's own. A trade is listed
 * once it is final, some seconds after it landed.
 */
export type MarketTrade = {
  /**
   * The trade's transaction, and its place among the pool's trades in that
   * transaction, from 0: the two together name the trade.
   */
  signature: string;
  ordinal: number;
  /** Unix time, in seconds, of the trade's block; null if the node didn't say. */
  at: number | null;
  side: "buy" | "sell";
  /**
   * What the trader paid (a buy, the trading fee included) or received (a
   * sale, the fee taken off).
   */
  amount: MarketPastAmount;
  /** The tokens bought or sold, in base units (6 decimals), written out in full. */
  tokens: string;
  /**
   * Who traded: the number of the Bench token their wallet owns, where the
   * chain shows one and Bench has confirmed whose it is
   * (app/lib/server/trader-numbers.ts); else the wallet. Never a name: who
   * is behind a number is for the lists of people to say
   * (app/lib/people/types.ts).
   */
  trader: { tt: number } | { wallet: string };
};

/** What `GET /api/market/tokens/<number>/trades` answers: one page of a token's trades. */
export type MarketTradesPayload = {
  /** Unix time, in seconds, when the server read the newest of these from the chain. */
  readAt: number;
  /** The read after that failed: these are the last trades that could be read. */
  stale: boolean;
  /** The newest first, 25 at the most. */
  trades: MarketTrade[];
  /**
   * What to ask the trades before these with (`?before=`); null if there
   * are none, or none within the route's reach.
   */
  older: string | null;
};

/**
 * Why a market route gave no numbers:
 * - `bad_request` (400): the path doesn't name a token by its number;
 * - `not_found` (404): no live token has that number;
 * - `gone` (410): the page of trades asked for can't be told from where it
 *   was left off any more: ask for the newest again;
 * - `unavailable` (503): the server couldn't read the chain, and holds
 *   nothing recent enough to answer with.
 */
export type MarketErrorCode =
  "bad_request" | "not_found" | "gone" | "unavailable";

/** What a market route answers instead, as every Bench route does. */
export type MarketErrorPayload = {
  error: { code: MarketErrorCode; message: string };
};
