/**
 * What Bench's market routes answer (app/lib/server/market-handlers.ts):
 *
 *   GET /api/market/tokens                       → MarketTokensPayload
 *   GET /api/market/tokens/<number>              → MarketTokenPayload
 *   GET /api/market/tokens/<number>/trades       → MarketTradesPayload
 *   GET /api/market/tokens/<number>/participants → MarketParticipantsPayload
 *   GET /api/market/tokens/<number>/holders      → MarketHoldersPayload
 *   GET /api/market/tokens/<number>/connections  → MarketConnectionsPayload
 *   GET /api/market/sol-usd/hours?at=<hours>     → SolUsdHoursPayload
 *
 * and the Map's route, a member's own while only founders may have it
 * (app/lib/server/market-map-handlers.ts):
 *
 *   GET /api/me/map                              → MarketMapPayload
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

/**
 * Where a token's chart comes from: GeckoTerminal's embedded chart
 * (geckoterminal-chart.ts), Birdeye's (birdeye-chart.ts) where the server's
 * MARKET_DATA_SOURCE says so, or nowhere, on a cluster neither follows.
 * `"soon"` is GeckoTerminal's for a token launched moments ago, whose first
 * candle it doesn't have yet (app/lib/server/first-candles.ts): only that
 * token's own answer says it, and the next ones tell when the chart is there.
 */
export type ChartSource = "none" | "soon" | "geckoterminal" | "birdeye";

/** The SOL/USD rate the dollar figures of an answer were worked out with. */
export type SolUsdRate = {
  /** Dollars per SOL. */
  usd: number;
  /** Unix time, in seconds, of the rate as its source gives it. */
  asOf: number;
  /** The source didn't answer when it was last asked: this is the last rate it gave before. */
  stale: boolean;
};

/**
 * SOL's price in dollars over one whole hour, as Bench's server keeps it
 * from CoinGecko, or from Birdeye where its MARKET_DATA_SOURCE says so
 * (app/lib/server/sol-usd-hours.ts): what a trade of that hour is shown in
 * dollars at (decided 2026-11-18; hour-rates.ts).
 */
export type SolUsdHour = {
  /** Unix time, in seconds, of the hour's start: a whole hour of UTC. */
  at: number;
  /** Dollars per SOL in that hour, as its source gives it. */
  usd: number;
};

/**
 * What `GET /api/market/sol-usd/hours?at=<hour>,<hour>,…` answers for the
 * hours it names (their starts, oldest first, 200 at the most).
 */
export type SolUsdHoursPayload = {
  /** Those of the hours named whose price the server has, oldest first. */
  hours: SolUsdHour[];
  /**
   * Asking again won't bring more for now: every hour named that is over
   * is here, or has no price to be had (older than the year the server
   * keeps, or its source had none within the last hour). False while the
   * server fetches the rest, and while an hour named isn't over yet, or
   * ended so lately that its price may still come: a page asks again then.
   */
  complete: boolean;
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
  /** The token's pool, as its launch record names it: on Meteora DLMM Pro. */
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
   * decimals), written out in full. No page shows its share of the supply
   * since 2026-11-14 (docs/creator-withdrawal-model.md, Template,
   * Transparency).
   */
  presaleTokens: string;
  /**
   * How many people the token's owner is connected with; null while Bench
   * can't tell. The one figure here that isn't on the chain: how many they
   * are is public (docs/README__Bench.md, Trade), and since 2026-11-14 their
   * token numbers (`MarketConnectionsPayload`, counted up to the same
   * mark); their names stay private.
   */
  connections: number | null;
  /** The owner's pulls so far. */
  pulls: number;
  /** Unix time, in seconds, of the last pull; null before the first. */
  lastPullAt: number | null;
  /** The launch record's restart flag: no pull on DLMM Pro sets it, so it is false. */
  restartPending: boolean;
  /**
   * Nobody can sell right now: the price is the pool's minimum, or so close
   * above it that no sale would bring a lamport. The pool then has no SOL to
   * pay a seller with. A page must say so.
   */
  atMinimum: boolean;
  /**
   * The token's last 24 hours and its 7-day line, from GeckoTerminal: null
   * where there is none (devnet, where the server asks nothing, or a token
   * Bench hasn't asked about yet). docs/docs-index.md, step 9, "Changed
   * 2026-11-14" and "Changed 2026-12-02".
   */
  trend: MarketTrend | null;
};

/**
 * A live token's figures from GeckoTerminal (Birdeye's until 2026-12-02),
 * as Bench last asked for them: the 24-hour ones every hour, the 7-day
 * line every 4 hours (decided 2026-11-14). The routes give them as they
 * are; nothing here is Bench's own reading of the chain.
 */
export type MarketTrend = {
  /** How far the price moved in the last 24 hours, in percent (-1.07 is −1.07%); null where GeckoTerminal has no figure. */
  change24hPct: number | null;
  /** Dollars traded in the last 24 hours; null where GeckoTerminal has no figure. */
  volume24hUsd: number | null;
  /** The price in dollars every 4 hours over the last 7 days, oldest first (at most 42 points); null until read. */
  spark7d: number[] | null;
};

/**
 * An amount of SOL at a past moment, in SOL only. A page shows a trade's
 * amount in dollars at SOL's price of the trade's hour, which comes apart
 * (`SolUsdHoursPayload`, hour-rates.ts); the dollar rate of a pull's moment
 * isn't kept.
 */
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
  /** Its event's restart flag (no pull on DLMM Pro sets it); null where the event wasn't read. */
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

/** A token's trusted sale, before its launch. */
export type MarketSale = {
  /** The n in "TT n". */
  number: number;
  mint: string;
  /** "open": deposits and take-backs; "closed": the owner closed it and the launch is on its way, nothing moves; "lapsed": closed 7 days ago without a launch, so open again. */
  phase: "open" | "closed" | "lapsed";
  /**
   * The launch has happened: the token's own state says live, and the
   * server's list doesn't have it as live yet (for up to a minute). `phase`
   * is "closed" then: nothing can be deposited or taken back, and the
   * depositors' tokens are being paid out.
   */
  launched: boolean;
  /** What is committed now. Frozen once the sale is closed. */
  committed: MarketAmount;
  /** How many depositors hold a deposit. */
  depositors: number;
  /** Unix time, in seconds, of the owner's close; null while the sale is open. */
  closedAt: number | null;
  /** The template's starting market cap; null while nothing can launch (Bench's DLMM Pro settings hold no template), and nothing is projected. */
  startingMarketCap: MarketAmount | null;
  /** What the launch would give with what is committed now; null without a template. */
  projected: {
    /** The opening market cap. */
    marketCap: MarketAmount;
    /** The tokens the sale would buy, in base units (6 decimals), written out in full: its share of the fixed supply is what the page shows. */
    tokens: string;
  } | null;
  /**
   * Whether Bench has confirmed who owns the token: the wallet its state
   * names on the chain belongs to the member whose token number this is
   * (app/lib/server/trader-numbers.ts). It names nobody. A page may put a
   * person to this token's number only where this is true: the lists of
   * people (app/lib/people/types.ts) go by number, and one that a page
   * still holds from before the token was opened can't know better.
   */
  ownerConfirmed: boolean;
};

/** What `GET /api/market/tokens/<number>` answers for a live token. */
export type MarketLiveTokenPayload = {
  /** As in `MarketTokensPayload`. */
  readAt: number;
  solUsd: SolUsdRate | null;
  chart: ChartSource;
  token: MarketToken;
  /** A live token's trusted sale is over. */
  sale: null;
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
 * What `GET /api/market/tokens/<number>` answers for a token whose trusted
 * sale runs: no price, no pool, no holders and no pulls yet.
 *
 * A token is still answered this way for up to a minute after its launch,
 * with its sale "closed": the server learns of a launch when it reads its
 * list of tokens again, and has the token's numbers from then on
 * (app/lib/server/market-handlers.ts).
 */
export type MarketSaleTokenPayload = {
  /**
   * Unix time, in seconds, when the server read the sale's figures from the
   * chain: a few seconds ago, and up to a minute while the chain can't be
   * read.
   */
  readAt: number;
  /** The read after `readAt` failed: these are the last figures that could be read, at most a minute old. */
  stale: boolean;
  solUsd: SolUsdRate | null;
  chart: ChartSource;
  token: null;
  sale: MarketSale;
  holders: null;
  pullHistory: null;
};

/** What `GET /api/market/tokens/<number>` answers: a live token, or a token whose trusted sale runs. */
export type MarketTokenPayload =
  MarketLiveTokenPayload | MarketSaleTokenPayload;

/**
 * One deposit in a token's trusted sale, as the chain has it
 * (app/lib/server/sale-book.ts): a depositor's ticket and what it holds now.
 */
export type MarketParticipant = {
  /**
   * Who deposited: the number of the Bench token their wallet owns, where
   * the chain shows one and Bench has confirmed whose it is
   * (app/lib/server/trader-numbers.ts); else the wallet. Never a name: who
   * is behind a number is for the lists of people to say
   * (app/lib/people/types.ts).
   */
  party: { tt: number } | { wallet: string };
  /** What their ticket holds. */
  amount: MarketAmount;
};

/** What `GET /api/market/tokens/<number>/participants` answers. */
export type MarketParticipantsPayload = {
  /** Unix time, in seconds, when the server read these from the chain. */
  readAt: number;
  /** The read after `readAt` failed, or a new one wasn't begun yet (the cap): these are the last participants read. */
  stale: boolean;
  /** How many depositors hold a deposit. */
  total: number;
  /** The largest deposit first, 100 at the most. */
  participants: MarketParticipant[];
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
 * One of a live token's largest holders, as the chain has them
 * (app/lib/server/holders-book.ts): a wallet and what it holds of the
 * token over all its token accounts. The token's own vaults and its pool
 * aren't holders.
 */
export type MarketHolder = {
  /**
   * Who holds: the number of the Bench token their wallet owns, where the
   * chain shows one and Bench has confirmed whose it is
   * (app/lib/server/trader-numbers.ts); else the wallet. Never a name: who
   * is behind a number is for the lists of people to say
   * (app/lib/people/types.ts).
   */
  party: { tt: number } | { wallet: string };
  /** The tokens held, in base units (6 decimals), written out in full. */
  amount: string;
};

/** What `GET /api/market/tokens/<number>/holders` answers: a live token's largest holders. */
export type MarketHoldersPayload = {
  /**
   * Unix time, in seconds, when the server read the holders from the chain.
   * It reads them again when the token has traded, been pulled or paid
   * out, and every five minutes besides, so they can trail by that much.
   */
  readAt: number;
  /** The read after `readAt` failed: these are the last holders that could be read, at most 10 minutes old. */
  stale: boolean;
  /** How many wallets hold the token in all: the figure a token's page shows as its holders. */
  total: number;
  /** The largest first, 20 at the most; equal amounts in the order of the wallets' addresses. */
  holders: MarketHolder[];
};

/**
 * What `GET /api/market/tokens/<number>/connections` answers: who a live
 * token's owner is connected with, by token number (decided 2026-11-14).
 * Only the numbers: never a name, a handle, a wallet or anything else of a
 * member. Who is behind a number is for the lists of people to say, to
 * whoever may see it (app/lib/people/join.ts).
 */
export type MarketConnectionsPayload = {
  /**
   * Unix time, in seconds, when the server read the list from its database:
   * up to a minute ago, as the token's `connections`, and up to 10 minutes
   * while the database can't be read.
   */
  readAt: number;
  /**
   * How many people the owner is connected with in all: the token's
   * `connections`. Both are counted up to the last 10-minute mark of
   * Bench's database, so they agree once both have been read since the
   * same mark (each server reads them again every minute).
   */
  total: number;
  /** Their token numbers, the lowest first, 2,000 at the most. Never the owner's own. */
  numbers: number[];
};

/**
 * What `GET /api/me/map` answers a founder, the only ones who may have it
 * until the Map opens to everyone (docs/docs-index.md, step 49): every
 * token on Bench's list, live or in its trusted sale, and every connection
 * between members that may be drawn, by token number (decided 2026-12-03:
 * every connection, also between two tokens still in their sale). Only numbers, the tokens'
 * addresses and two flags: never a name, a handle, a wallet or anything
 * else of a member. Who is behind a number is for the lists of people to
 * say, to whoever may see it (app/lib/people/join.ts), and the live
 * tokens' figures are `MarketTokensPayload`'s.
 */
export type MarketMapPayload = {
  /**
   * Unix time, in seconds, when the server read the map: up to a minute
   * ago, and up to 10 minutes while its database can't be read.
   */
  readAt: number;
  /** Every token on the list, the lowest number first. */
  tokens: MarketMapToken[];
  /**
   * The connections, each as the two members' token numbers, the smaller
   * first, in the order of the numbers. Counted up to the last 10-minute
   * mark of Bench's database, like a token's `connections`. A number that
   * no token has is a member whose token isn't open yet. A token whose
   * owner Bench hasn't confirmed has no lines.
   */
  links: [number, number][];
  /** False where there were more connections than one answer carries (20,000): those of the lowest numbers are given. */
  complete: boolean;
};

/** A token on the map. */
export type MarketMapToken = {
  /** The n in "TT n". */
  number: number;
  /** The token's address. */
  mint: string;
  /** Whether the server's list has it as live: up to a minute old, so `MarketTokensPayload` tells it first. */
  live: boolean;
  /** Whether Bench has confirmed its owner: else nobody is put to its number, and it has no lines. */
  ownerConfirmed: boolean;
};

/**
 * Why a market route gave no numbers:
 * - `bad_request` (400): the path doesn't name a token by its number;
 * - `not_found` (404): no token has that number. For a token's trades and
 *   its holders: no live token has it. For a sale's participants: no token
 *   whose trusted sale runs has it. For an owner's connections: no live
 *   token whose owner Bench has confirmed has it;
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

/**
 * One wallet's place on the leaderboard (`GET /api/market/leaderboard`):
 * public chain data, a wallet with its TT number where it owns a Bench
 * token, never a name. The browser puts a name to a TT number only where
 * the viewer may see who it is (app/lib/people/join.ts; decided 2026-11-12).
 */
export type LeaderboardRow = {
  /** 1 for the most. */
  rank: number;
  wallet: string;
  /** The number of the token this wallet owns; null if it owns none. */
  tt: number | null;
  /** Its live Bench tokens at the market's price and its open trusted-sale deposits. */
  value: MarketAmount;
  /** The SOL behind the wallet's own token, where that token is live; null otherwise. */
  trustedWith: MarketAmount | null;
};

/** `GET /api/market/leaderboard`: one page of the ranking, the most first. */
export type LeaderboardPayload = {
  /** Unix time, in seconds, when the ranking was worked out: up to a minute ago. */
  readAt: number;
  /**
   * Unix time, in seconds, of the oldest holders read that the ranking took
   * from what the holders job stored; null where every token's holders were
   * read from the chain for it.
   */
  storedSince: number | null;
  /** Every live token's holders were read whole; false: some figures may be too low. */
  complete: boolean;
  solUsd: SolUsdRate | null;
  /** How many wallets are ranked. */
  total: number;
  rows: LeaderboardRow[];
};

/**
 * `GET /api/market/leaderboard/values`: what every ranked wallet is worth,
 * in lamports, the most first, and nothing else: the viewer's own browser
 * finds its place among them, so no request names the viewer's wallet.
 */
export type LeaderboardValuesPayload = {
  /** The same ranking's time as a page of it gives. */
  readAt: number;
  values: string[];
};
