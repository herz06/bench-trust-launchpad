import "server-only";
import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS, SalePhase } from "../../generated/bench";
import type { KnownPerson } from "../identity/types";
import type { ChartSource } from "../market/types";
import { createBirdeyeGate, type BirdeyeGate } from "./birdeye-gate";
import { createBirdeyeHours } from "./birdeye-hours";
import { createCachedRead, type CachedRead } from "./cached-read";
import {
  asOneReader,
  createChainHistory,
  sharedPacedSender,
  type PacedSender,
} from "./chain-history";
import { createCoinGeckoHours } from "./coingecko-hours";
import {
  connectionCounts,
  connectionGraph,
  connectionNumbers,
  publicConnections,
} from "./connections";
import {
  createHoldersBook,
  createHoldersRpc,
  type HoldersBook,
  type HoldersRead,
} from "./holders-book";
import { serverEnv, type Cluster, type MarketDataSource } from "./env";
import { createFirstCandles, type FirstCandles } from "./first-candles";
import { listDeposits, listSales, type SaleSummary } from "./launch-chain";
import type { LeaderboardDependencies } from "./leaderboard-handlers";
import {
  createLeaderboard,
  LEADERBOARD_SOURCE_TIMEOUT_MS,
  type LeaderboardDeps,
} from "./leaderboard-runtime";
import { readMarketSnapshot, type TokenMarket } from "./market-chain";
import { createMarketMap, type MapListedToken } from "./market-map";
import { createMarketTrends, type MarketTrends } from "./market-trends";
import type {
  ConnectionsRead,
  MarketConnectionsDependencies,
} from "./market-connections-handlers";
import type {
  MarketHandlerDependencies,
  MarketTokenDependencies,
  ReadSnapshot,
} from "./market-handlers";
import type { MarketHoldersDependencies } from "./market-holders-handlers";
import type { MarketMapDependencies } from "./market-map-handlers";
import type { MarketParticipantsDependencies } from "./market-participants-handlers";
import {
  readPublicConnections,
  readPublicPeople,
  type PublicPeopleDependencies,
} from "./people-handlers";
import type { MarketTradesDependencies } from "./market-trades-handlers";
import { createPoolTrades, type PoolTrades } from "./pool-trades";
import {
  createSaleBook,
  createSaleRpc,
  readSalesFigures,
  SALE_FIGURES_REFRESH_MS,
  SALE_STALE_MS,
  type SaleBook,
  type SaleFigures,
  type SaleFiguresRead,
} from "./sale-book";
import { createSolUsdSource, type SolUsdSource } from "./sol-usd";
import { createSolUsdHours, type SolUsdHours } from "./sol-usd-hours";
import type { SolUsdHoursDependencies } from "./sol-usd-hours-handlers";
import { createAccountReader, type AccountReader } from "./token-chain";
import { createTokenHoldersStore } from "./token-holders-store";
import {
  CONNECTION_COUNTS_REFRESH_MS,
  CONNECTION_COUNTS_RETRY_MS,
  createTokenDirectory,
  DIRECTORY_READ_TIMEOUT_MS,
  type TokenDirectory,
  type TokenOwners,
} from "./token-directory";
import { syncLiveToken } from "./token-events-runtime";
import { createTraderNumbers, type TraderNumbers } from "./trader-numbers";
import { isTrialTokenNumber } from "../trial-tokens";
import { serverTrialFilter } from "./trial-filter";
import { createTokenEventStore } from "./token-events-store";
import type { StoredTokenEvent } from "./token-events-types";
import { publicPeople } from "./visibility";
import { membersForWallets } from "./wallets";
import { within } from "./within";

/**
 * The market routes' dependencies from the server's settings: the chain on
 * SOLANA_RPC_URL (it may carry an API key: never log it or its errors), the
 * SOL/USD rate from CoinGecko with COINGECKO_API_KEY (a secret too), which
 * on mainnet brings the live tokens' trends from GeckoTerminal as well,
 * SOL's past prices by the hour from CoinGecko too, or from Birdeye with
 * BIRDEYE_API_KEY (one more secret) where MARKET_DATA_SOURCE says so, and the
 * one snapshot of every live token that both routes answer from.
 *
 * The snapshot is kept here so that the server's RPC is asked the same
 * whether one person looks or a thousand:
 * - the list of every token, with the phase its trusted sale is in, is read
 *   again at most every 60 seconds (a search through the program's
 *   accounts, the costly part), and once more as soon as a sale's figures
 *   show that its token has launched. The live tokens are the ones it has
 *   as live; it changes when a token is opened and when one launches;
 * - the live tokens' numbers at most every 5 seconds (a few requests per
 *   hundred tokens);
 * - the figures of the tokens whose sale runs at most every 5 seconds, all
 *   of them in one read, and only when a page asks for one of them;
 * - one read of each is in flight at a time, and whoever asks meanwhile
 *   waits for it.
 * In memory, so per server instance, like the rate limits.
 *
 * A token whose sale still runs has no numbers in the snapshot. Its figures
 * come from that one read of every listed sale's token state; who has
 * deposited is read when a page asks (sale-book.ts), for the token the list
 * names under that number.
 *
 * The one figure that isn't the chain's, how many people a token's owner is
 * connected with, comes from the server's token directory
 * (token-directory.ts), which is made here over the same snapshot and list.
 */

/**
 * Whether a cluster's tokens have a chart to embed. GeckoTerminal and
 * Birdeye both follow mainnet, and know neither a local chain nor devnet. A
 * cluster added to `CLUSTERS` has to be answered for here, or this doesn't
 * compile.
 */
export const CHARTS_FOLLOW: Record<Cluster, boolean> = {
  localnet: false,
  devnet: false,
  mainnet: true,
};

/**
 * Where a cluster's token charts come from (app/lib/market/types.ts):
 * GeckoTerminal's or Birdeye's, as the server's MARKET_DATA_SOURCE says,
 * and nowhere on a cluster they don't follow.
 */
export function chartSourceFor(
  cluster: Cluster,
  source: MarketDataSource
): ChartSource {
  return CHARTS_FOLLOW[cluster] ? source : "none";
}

/** The least time between two reads of the list of every token, which says which are live. */
export const LIVE_TOKENS_REFRESH_MS = 60_000;
/** The least time between two reads of the tokens' numbers. */
export const MARKET_REFRESH_MS = 5_000;
/** How old the last snapshot may be served when the chain can't be read. */
export const MARKET_STALE_MS = 60_000;
/**
 * How long the chain gets for one read. A node that hangs would otherwise
 * hold every visitor's request for as long as it likes: past this the read
 * counts as failed, and whatever it still brings is dropped.
 */
export const MARKET_READ_TIMEOUT_MS = 10_000;

/**
 * A live token as the chain lists it, with the wallet its token state names
 * as its owner.
 */
export type LiveToken = Pick<SaleSummary, "number" | "mint" | "owner">;

/**
 * A token whose trusted sale isn't over, as the chain lists it: what never
 * changes of it, with the wallet its token state names as its owner. Where
 * its sale stands is read from its state when a page asks, with every
 * listed sale's (`MarketSnapshots.saleFigures`).
 */
export type ListedSale = Pick<SaleSummary, "number" | "mint" | "owner">;

/** A token's sale as the list is made from it (launch-chain.ts: listSales). */
export type SaleOnChain = Pick<
  SaleSummary,
  "number" | "mint" | "owner" | "phase"
>;

export type MarketSnapshots = {
  /**
   * The snapshot of every live token, read again first if it is 5 seconds
   * old, with the time its read began. If that read fails, the last one
   * while it is younger than 60 seconds; null if there is none. Never
   * rejects.
   */
  snapshot(): Promise<ReadSnapshot | null>;
  /**
   * The live tokens as they were last listed, read again first if that list
   * is 60 seconds old; null without any list. Never rejects.
   *
   * For the server alone. A snapshot holds no owner, and no market route
   * sends one: the owner's wallet is what leads to the member behind a
   * token, and only the token directory follows it (token-directory.ts).
   */
  liveTokens(): Promise<readonly LiveToken[] | null>;
  /**
   * The token with this number whose sale the list has as not live, from
   * the same list, read again first if it is 60 seconds old; null if the
   * list has no such token, or there is no list. Never rejects.
   *
   * `number` is the number as text, written the one way there is: "007"
   * and digits too many to be a number are nobody's. A number that more
   * than one token state of the list claims is nobody's either: the
   * program gives each number one token, and a list that says otherwise is
   * no ground to show a sale on.
   *
   * For the server alone, like `liveTokens`: it names the owner's wallet,
   * which the sale's token state is found with (sale-book.ts).
   */
  sale(number: string): Promise<ListedSale | null>;
  /**
   * The figures of the sale `sale(number)` names, as its token state has
   * them, from the one read of every listed sale's token state: read again
   * first if it is 5 seconds old, with the time its read began. If that
   * read fails, the last one, marked stale, while it is younger than 60
   * seconds. Null if the list has no such sale (nothing is read then), or
   * there are no figures of it to serve. Never rejects.
   */
  saleFigures(number: string): Promise<SaleFiguresRead | null>;
  /**
   * Every listed token's owner with its token's number, live or in its
   * sale, from the same list as `liveTokens`; null without any list. Never
   * rejects. A number or a wallet that the list has more than once stands
   * for nothing: the program gives each number one token and each wallet
   * one token.
   *
   * For the leaderboard (leaderboard-runtime.ts), whose rows show a wallet
   * with its TT number: the chain shows that link to anyone, and no name
   * ever goes with it (decided 2026-11-12; docs/connections-and-approvals.md,
   * Hidden wallets).
   */
  owners(): Promise<ReadonlyMap<Address, number> | null>;
  /**
   * Every listed token, live or in its sale, with the wallet its token state
   * names as its owner, from the same list as `liveTokens`; null without any
   * list. Never rejects. As the chain lists them: a number or a wallet that
   * is listed more than once is so here too, for the reader to refuse
   * (token-directory.ts: confirmOwners). `live` is the list's phase, up to a
   * minute old: a token that launched since is listed as not live yet.
   *
   * For the server alone, like `liveTokens`: for the map's read
   * (market-map.ts), which sends nothing of an owner but whether Bench has
   * confirmed them.
   */
  listedTokens(): Promise<readonly MapListedToken[] | null>;
};

/** Each owner with its number, where neither is listed more than once (see `owners`). */
export function ownersOf(
  tokens: readonly Pick<SaleSummary, "number" | "owner">[]
): ReadonlyMap<Address, number> {
  const timesNumbered = new Map<number, number>();
  for (const { number } of tokens)
    timesNumbered.set(number, (timesNumbered.get(number) ?? 0) + 1);
  const owners = new Map<Address, number>();
  const twice = new Set<Address>();
  for (const { owner, number } of tokens) {
    if (timesNumbered.get(number) !== 1) continue;
    if (owners.has(owner)) twice.add(owner);
    owners.set(owner, number);
  }
  for (const owner of twice) owners.delete(owner);
  return owners;
}

/** The list as it is kept: the live tokens, the others by their number as text, and all of them as listed. */
type Listed = {
  live: LiveToken[];
  sales: ReadonlyMap<string, ListedSale>;
  all: readonly MapListedToken[];
};

/** One read of the list, as it is kept. */
function listed(sales: readonly SaleOnChain[]): Listed {
  const timesListed = new Map<number, number>();
  for (const { number } of sales)
    timesListed.set(number, (timesListed.get(number) ?? 0) + 1);
  const live: LiveToken[] = [];
  const others = new Map<string, ListedSale>();
  for (const sale of sales) {
    if (sale.phase === SalePhase.Live) live.push(sale);
    else if (timesListed.get(sale.number) === 1)
      // Written out: the phase isn't kept. It is a minute old at the most
      // here, and a page is told what the token's own state says now.
      others.set(sale.number.toString(), {
        number: sale.number,
        mint: sale.mint,
        owner: sale.owner,
      });
  }
  // Written out too: nothing of the list but what never changes, and the
  // phase as whether the token is live.
  const all = sales.map(({ number, mint, owner, phase }) => ({
    number,
    mint,
    owner,
    live: phase === SalePhase.Live,
  }));
  return { live, sales: others, all };
}

/**
 * The server's snapshot over a chain reader and a lister of every token's
 * sale (launch-chain.ts: listSales); tests pass their own.
 *
 * - A list that can't be read again doesn't stop the numbers: the tokens
 *   listed last are read on, however old that list is. A token never stops
 *   being live, so an old list only lacks the newest tokens, and every
 *   token's own accounts are read each time anyway. Without any list there
 *   is no snapshot, and the list is tried again with the next one, 5
 *   seconds later.
 * - A token the list has as not live may have launched since, the sooner
 *   the older the list is. So nothing but its number, its mint and its
 *   owner's wallet is taken from the list: none of them ever changes.
 * - **A launch is seen in the figures first:** they are read every 5 seconds
 *   while somebody looks at a sale, the list only every 60. A read of them
 *   that finds a token live has the list and the numbers read again with
 *   the next snapshot, so a token's page turns live some 5 seconds after
 *   that rather than up to a minute (decided 2026-12-14). Both are read at
 *   "confirmed", so the list has the token as live too; should a node's
 *   search lag behind, the list is read again every 5 seconds until it has.
 * - The figures of the tokens the list has as not live come from their
 *   token states, every one of the list's in one read, through the same
 *   reader as the snapshot: a request per hundred
 *   (sale-book.ts: readSalesFigures). However many visitors ask for
 *   however many sales, that is one read per 5 seconds at the most, and
 *   none while nobody asks for a sale. A number the list has no sale for
 *   sets off nothing. A read gets 10 seconds, like the snapshot's; if it
 *   fails, the last one is served, marked stale, while it is younger than
 *   60 seconds.
 * - What fails is logged as a code, once per failed read, and tokens that a
 *   snapshot or a read of the figures left out whenever their count
 *   changes. No error's text is logged: it could name the RPC URL.
 */
export function createMarketSnapshots(deps: {
  reader: Pick<AccountReader, "getAccounts">;
  /** Every token's sale, in whatever phase it is. */
  listSales(): Promise<readonly SaleOnChain[]>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: Bench's program. */
  programAddress?: Address;
  /** Default: MARKET_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): MarketSnapshots {
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? MARKET_READ_TIMEOUT_MS;
  const list = createCachedRead({
    async read() {
      try {
        return listed(await within(deps.listSales(), readTimeoutMs));
      } catch (error) {
        // The line this list had as the list of live tokens: without it
        // there are none.
        console.error("[market] live-tokens: unreadable");
        throw error;
      }
    },
    refreshMs: LIVE_TOKENS_REFRESH_MS,
    // Without any list there is no snapshot, so the next snapshot's read
    // tries the list again: no sooner than snapshots are read.
    retryMs: 0,
    staleMs: Infinity,
    now: deps.now,
  });
  /** How many tokens the last snapshot left out. */
  let leftOut = 0;
  const snapshots = createCachedRead({
    async read() {
      const readAt = Math.floor(now() / 1000);
      const tokens = await list.get();
      // The list's own failure is logged above.
      if (!tokens) throw new Error("The live tokens can't be listed");
      const { live } = tokens.value;
      let snapshot: ReadSnapshot;
      try {
        snapshot = {
          ...(await within(
            readMarketSnapshot({
              reader: deps.reader,
              listLiveTokens: async () => live,
              programAddress: deps.programAddress,
            }),
            readTimeoutMs
          )),
          readAt,
        };
      } catch (error) {
        console.error("[market] snapshot: unreadable");
        throw error;
      }
      if (snapshot.leftOut !== leftOut) {
        leftOut = snapshot.leftOut;
        if (leftOut > 0) console.error("[market] snapshot: tokens_left_out");
      }
      return snapshot;
    },
    refreshMs: MARKET_REFRESH_MS,
    staleMs: MARKET_STALE_MS,
    now: deps.now,
  });
  /** How many sales the last read of their figures left out. */
  let salesLeftOut = 0;
  const salesFigures = createCachedRead({
    async read() {
      const readAt = Math.floor(now() / 1000);
      const tokens = await list.get();
      // The list's own failure is logged above.
      if (!tokens) throw new Error("The sales can't be listed");
      let figures: Map<Address, SaleFigures | null>;
      try {
        figures = await within(
          readSalesFigures(
            deps.reader,
            [...tokens.value.sales.values()],
            deps.programAddress
          ),
          readTimeoutMs
        );
      } catch (error) {
        console.error("[market] sales: unreadable");
        throw error;
      }
      // Launched since the list was read, which has these as not live: the
      // next snapshot, which every route asks for first, reads both again.
      if ([...figures.values()].some((one) => one?.phase === SalePhase.Live)) {
        list.expire();
        snapshots.expire();
      }
      const leftOut = [...figures.values()].filter(
        (one) => one === null
      ).length;
      if (leftOut !== salesLeftOut) {
        salesLeftOut = leftOut;
        if (leftOut > 0) console.error("[market] sales: tokens_left_out");
      }
      return { figures, readAt };
    },
    refreshMs: SALE_FIGURES_REFRESH_MS,
    staleMs: SALE_STALE_MS,
    now: deps.now,
  });
  const sale = async (number: string) =>
    (await list.get())?.value.sales.get(number) ?? null;
  return {
    async owners() {
      const value = (await list.get())?.value;
      return value ? ownersOf([...value.live, ...value.sales.values()]) : null;
    },
    async snapshot() {
      return (await snapshots.get())?.value ?? null;
    },
    async liveTokens() {
      return (await list.get())?.value.live ?? null;
    },
    async listedTokens() {
      return (await list.get())?.value.all ?? null;
    },
    sale,
    async saleFigures(number) {
      // What the list says, before anything is read: a number without a
      // sale costs the chain nothing.
      const listed = await sale(number);
      if (!listed) return null;
      const read = await salesFigures.get();
      // None where the read left the sale out, and where the list that
      // found it is newer than the last read.
      const figures = read?.value.figures.get(listed.mint);
      return read && figures
        ? { ...figures, readAt: read.value.readAt, stale: read.stale }
        : null;
    },
  };
}

/**
 * What the server asks of Birdeye and of CoinGecko, one of each for the
 * whole server process. The dev server loads each route's modules apart
 * from the others', and a source per route had them ask Birdeye in the same
 * second: its free plan answers one request a second and refuses the next
 * with 429, so a page got no rate and showed SOL until the next answer (seen
 * 2026-11-14). Kept on `globalThis`, as db.ts keeps its pool.
 * - The gate (birdeye-gate.ts): every request to Birdeye waits its turn
 *   there, one at a time and 1.1 seconds apart: SOL's past hours', where
 *   MARKET_DATA_SOURCE is `birdeye`, and none otherwise (since 2026-12-14).
 * - The SOL/USD rate (sol-usd.ts), from CoinGecko with its key (Birdeye's
 *   until 2026-12-02): every route that answers in dollars asks the same
 *   cache, so CoinGecko is asked for it once a minute at most in all,
 *   outside the gate.
 * - The live tokens' trends (market-trends.ts), from GeckoTerminal through
 *   CoinGecko's API with its own key (Birdeye's until 2026-12-02): each
 *   token's 24-hour figures every hour and its 7-day line every 4 hours,
 *   asked for behind the answers one request at a time, outside the gate,
 *   and only on mainnet: on devnet and a local chain nothing is fetched.
 * - Whether GeckoTerminal has a new token's first candle (first-candles.ts),
 *   with the same key: every 10 seconds at the most for a token launched
 *   within the last 10 minutes whose page somebody looks at, behind the
 *   answers, until it is there. Asked only where the chart is
 *   GeckoTerminal's (market-handlers.ts), so only on mainnet.
 * - SOL's price by the hour (sol-usd-hours.ts), from CoinGecko or from
 *   Birdeye, as MARKET_DATA_SOURCE says: the hours a page shows trades of,
 *   each asked for once and kept for a year, behind the answers; on every
 *   cluster, SOL's price being the same on all of them.
 */
const processSources = globalThis as typeof globalThis & {
  benchBirdeyeGate?: BirdeyeGate;
  benchSolUsd?: SolUsdSource;
  benchMarketTrends?: MarketTrends;
  benchFirstCandles?: FirstCandles;
  benchSolUsdHours?: SolUsdHours;
};
function sharedBirdeyeGate(): BirdeyeGate {
  return (processSources.benchBirdeyeGate ??= createBirdeyeGate());
}
function sharedSolUsd(): SolUsdSource {
  return (processSources.benchSolUsd ??= createSolUsdSource({
    apiKey: serverEnv.COINGECKO_API_KEY,
  }));
}
function sharedTrends(): MarketTrends {
  return (processSources.benchMarketTrends ??= createMarketTrends({
    apiKey: serverEnv.COINGECKO_API_KEY,
    cluster: serverEnv.SOLANA_CLUSTER,
  }));
}
function sharedFirstCandles(): FirstCandles {
  return (processSources.benchFirstCandles ??= createFirstCandles({
    apiKey: serverEnv.COINGECKO_API_KEY,
  }));
}
function sharedSolUsdHours(): SolUsdHours {
  return (processSources.benchSolUsdHours ??= createSolUsdHours({
    source:
      serverEnv.MARKET_DATA_SOURCE === "birdeye"
        ? createBirdeyeHours({
            apiKey: serverEnv.BIRDEYE_API_KEY,
            gate: sharedBirdeyeGate(),
          })
        : createCoinGeckoHours({ apiKey: serverEnv.COINGECKO_API_KEY }),
  }));
}

/**
 * The SOL hours route's dependencies for this server: the one store of
 * SOL's past prices of the process (above), and the wall clock.
 */
export const solUsdHoursDependencies: SolUsdHoursDependencies = {
  prices: (hours) => sharedSolUsdHours().prices(hours),
  now: () => Date.now(),
};

/**
 * Bench's own trial tokens (trial-filter.ts: `serverTrialFilter`) are left
 * out at the four places below where this server reads what everyone's
 * lists are made of: the chain's list of sales, the deposits, the token
 * numbers of wallets, and the public profiles. The jobs read the chain's
 * list themselves (launcher-runtime.ts, index-tokens-runtime.ts,
 * index-holders-runtime.ts) and so serve a hidden token like any other.
 */

/** A reading of wallets' token numbers in which a hidden trial token's owner has none. */
function withoutTrialNumbers(numbers: TraderNumbers): TraderNumbers {
  return {
    numbers: async (wallets) =>
      serverTrialFilter().numbers(await numbers.numbers(wallets)),
  };
}

/**
 * This server's snapshot, SOL/USD rate and token directory: made on first
 * use, so importing this module never needs the settings.
 */
let market:
  | (MarketSnapshots & { solUsd: SolUsdSource; directory: TokenDirectory })
  | undefined;

function serverMarket() {
  if (!market) {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    const snapshots = createMarketSnapshots({
      reader: createAccountReader(rpcUrl),
      // Bench's own trial tokens aren't on the list while they are hidden:
      // everything a page shows of a token starts from it.
      listSales: async () => serverTrialFilter().sales(await listSales(rpcUrl)),
    });
    market = {
      ...snapshots,
      solUsd: sharedSolUsd(),
      directory: createTokenDirectory({
        snapshot: snapshots.snapshot,
        liveTokens: snapshots.liveTokens,
        membersForWallets: (wallets) => membersForWallets(wallets),
        connectionCounts: (memberIds) => connectionCounts(memberIds),
      }),
    };
  }
  return market;
}

/** The market routes' dependencies for this server. */
export const marketDependencies: MarketHandlerDependencies = {
  snapshot: () => serverMarket().snapshot(),
  solUsd: () => serverMarket().solUsd.rate(),
  chart: () =>
    chartSourceFor(serverEnv.SOLANA_CLUSTER, serverEnv.MARKET_DATA_SOURCE),
  connections: () => serverMarket().directory.connections(),
  async confirmedOwners() {
    const owners = await serverMarket().directory.owners();
    return owners ? new Set(owners.members.keys()) : null;
  },
  trends: async (mints, launches) => sharedTrends().trends(mints, launches),
};

/**
 * Who owns this server's live tokens (token-directory.ts), for the routes
 * that say who may be named behind a token (below, and people-runtime.ts).
 * Members' internal ids: never to be sent or logged.
 */
export function tokenOwners(): Promise<TokenOwners | null> {
  return serverMarket().directory.owners();
}

// ---------------------------------------------------------------- the public profiles

/** The least time between two reads of the public profiles from the database. */
export const PUBLIC_PEOPLE_REFRESH_MS = 15_000;
/** How long the database gets for them. */
export const PUBLIC_PEOPLE_TIMEOUT_MS = 3_000;

/**
 * The profiles everyone may see, kept for everyone who asks: read from the
 * database at most every 15 seconds, with one read in flight, and with
 * them which of them each live token's owner is connected with (since
 * 2026-12-02), read for the profiles just read, so the two always go
 * together (where that second read fails, the profiles go with none). A
 * profile that is public stays public, so if a read fails the last list is
 * served while it is younger than a minute: it can only lack the newest.
 */
export function createPublicPeople(deps: {
  /** The profiles as the route lists them (people-handlers.ts: readPublicPeople). */
  read(): Promise<readonly KnownPerson[]>;
  /** Which of `people` each live token's owner is connected with (people-handlers.ts: readPublicConnections). Default: none. */
  connected?(people: readonly KnownPerson[]): Promise<Record<string, number[]>>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: PUBLIC_PEOPLE_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): Required<PublicPeopleDependencies> {
  const both = async () => {
    const people = await deps.read();
    // The profiles say who is behind a token; the connections only add
    // pictures to a row. So these can't keep the profiles from being served.
    let connected: Record<string, number[]> = {};
    try {
      connected = (await deps.connected?.(people)) ?? {};
    } catch {
      console.error("[market] people: connections unreadable");
    }
    return { people, connected };
  };
  const profiles = createCachedRead({
    async read() {
      try {
        return await within(
          both(),
          deps.readTimeoutMs ?? PUBLIC_PEOPLE_TIMEOUT_MS
        );
      } catch (error) {
        console.error("[market] people: unreadable");
        throw error;
      }
    },
    refreshMs: PUBLIC_PEOPLE_REFRESH_MS,
    staleMs: MARKET_STALE_MS,
    now: deps.now,
  });
  return {
    async people() {
      return (await profiles.get())?.value.people ?? null;
    },
    async connected() {
      return (await profiles.get())?.value.connected ?? null;
    },
  };
}

/** This server's public profiles: made on first use. */
let publicProfiles: Required<PublicPeopleDependencies> | undefined;

/** This server's public profiles, made on first use. */
function keptPublicProfiles() {
  publicProfiles ??= createPublicPeople({
    // A test account that published its profile isn't among them while
    // the trial tokens are hidden.
    read: async () =>
      serverTrialFilter().people(
        await readPublicPeople({
          owners: tokenOwners,
          publicPeople: (pulled) => publicPeople(pulled),
        })
      ),
    // For those profiles alone, so a hidden one is in no token's row; and
    // a hidden trial token is no live token here (`tokenOwners`).
    connected: (people) =>
      readPublicConnections(people, {
        owners: tokenOwners,
        publicConnections: (publicIds, ownerIds) =>
          publicConnections(publicIds, ownerIds),
      }),
  });
  return publicProfiles;
}

/**
 * `GET /api/market/people`'s dependencies for this server. Like every
 * market route's, they read no session: the list is the same for everyone.
 */
export const publicPeopleDependencies: PublicPeopleDependencies = {
  people: () => keptPublicProfiles().people(),
  connected: () => keptPublicProfiles().connected(),
};

// ---------------------------------------------------------------- the map

/** This server's map: made on first use. */
let marketMap: ReturnType<typeof createMarketMap> | undefined;

/**
 * The map's dependencies for this server (market-map.ts): every token on
 * the same list as the market's routes, which leaves out a hidden trial
 * token; its owner confirmed by the token directory's rule, from the same
 * lookup of wallets; and every connection by token number up to the public
 * mark, without a hidden trial number's. They read no session: the one
 * route that serves the map, for founders only until the Map opens to
 * everyone (docs/docs-index.md, step 49), reads it in
 * founders-map-runtime.ts.
 */
export function marketMapDependencies(): MarketMapDependencies {
  const map = (marketMap ??= createMarketMap({
    listedTokens: () => serverMarket().listedTokens(),
    membersForWallets: (wallets) => membersForWallets(wallets),
    connectionGraph: () => connectionGraph(),
    hidden: (number) =>
      serverTrialFilter().hidden && isTrialTokenNumber(number),
  }));
  return { map: () => map.map() };
}

// ---------------------------------------------------------------- a token's pulls

/** A token's newest stored pulls, oldest first, and how many of its pulls are stored in all. */
type StoredPulls = { pulls: readonly StoredTokenEvent[]; stored: number };

/** How many of a token's pulls its route lists: the newest. */
export const PULLS_LISTED = 50;
/** The least time between two reads of one token's stored pulls from the database. */
export const STORED_PULLS_REFRESH_MS = 5_000;
/**
 * How long the database gets for them. The token's numbers wait for its list
 * of pulls: past this they go out without it.
 */
export const STORED_PULLS_TIMEOUT_MS = 3_000;
/**
 * The least time between two readings of one token's new events from the
 * chain that its route starts. A pull is stored once it is final, about 13
 * seconds after it landed, so the first reading or two find nothing yet.
 */
export const READ_BEHIND_INTERVAL_MS = 15_000;
/**
 * The most requests one such reading makes for the transactions the list
 * names: a pull is one transaction, and whatever lies in front of it is the
 * job's to work through (index-tokens.ts), not a visitor's request's.
 */
export const READ_BEHIND_MAX_TRANSACTIONS = 50;
/**
 * The most entries of a token's list one such reading looks at: two
 * requests' worth. Anyone can make that list long, and a reading started
 * by a visitor's request mustn't grow with it: a longer list is the job's.
 */
export const READ_BEHIND_MAX_LISTED = 2_000;
/**
 * The most whole blocks one such reading asks for: none. A slot with more
 * of a token's transactions than are fetched one by one is read as its
 * block (token-events.ts), which is every transaction of that slot:
 * megabytes that this process would take in and work through while it
 * answers visitors. Anyone can fill a slot that way for a few thousand
 * lamports, so such a slot is the job's too, with whatever lies behind it.
 */
export const READ_BEHIND_MAX_BLOCKS = 0;
/** The three together, as the reader takes them. */
export const READ_BEHIND_LIMITS = {
  maxTransactions: READ_BEHIND_MAX_TRANSACTIONS,
  maxListed: READ_BEHIND_MAX_LISTED,
  maxBlocks: READ_BEHIND_MAX_BLOCKS,
} as const;

/**
 * What a token's route needs besides the numbers: its stored pulls, and a
 * way to have its new ones read (docs/docs-index.md, step 8: a pull is shown
 * in lists).
 *
 * The route is open to everyone, so neither grows with the visitors, or
 * with what anyone puts on the chain:
 * - a token's stored pulls are read from the database at most every 5
 *   seconds, with one read in flight, like the chain's snapshot. Only the
 *   newest 50 are read, and a read that takes longer than 3 seconds counts
 *   as failed;
 * - a token's new events are read from the chain at most every 15 seconds,
 *   one reading at a time, and only while the chain counts a pull that
 *   isn't stored. A reading runs after the answer (`runAfter` is Next's
 *   `after`), looks at no more than 2,000 entries of the token's list,
 *   makes no more than 50 requests for the transactions they name and none
 *   for a whole block, stores only what is final, and changes nothing if
 *   it runs twice (token-events.ts). A longer list, or a slot crowded with
 *   transactions that name the token's record, is left to the job, and a
 *   pull behind it shows once the job has read that far. Every reading's
 *   requests go out through the one line this server has for its RPC
 *   (chain-history.ts), so readings of many tokens at once send no faster
 *   than one.
 *
 * What fails is logged as a code, once per failed read. In memory, so per
 * server instance.
 */
export function createTokenPulls(deps: {
  /** A token's newest stored pulls, oldest first, and how many are stored in all. */
  storedPulls(mint: Address): Promise<StoredPulls>;
  /** Reads a token's new events into the database. */
  syncToken(mint: Address): Promise<unknown>;
  /** Runs a task once the answer is out. */
  runAfter(task: () => Promise<void>): void;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: STORED_PULLS_TIMEOUT_MS. */
  storedPullsTimeoutMs?: number;
}): Pick<MarketTokenDependencies, "storedPulls" | "readBehind"> {
  const now = deps.now ?? Date.now;
  const storedPullsTimeoutMs =
    deps.storedPullsTimeoutMs ?? STORED_PULLS_TIMEOUT_MS;
  const stored = new Map<string, CachedRead<StoredPulls>>();
  /** When each token's reading was last started. */
  const started = new Map<string, number>();
  /** The tokens whose reading hasn't ended. */
  const reading = new Set<string>();
  return {
    async storedPulls(mint) {
      let cache = stored.get(mint);
      if (!cache) {
        cache = createCachedRead({
          async read() {
            try {
              return await within(
                deps.storedPulls(mint as Address),
                storedPullsTimeoutMs
              );
            } catch (error) {
              console.error("[market] pulls: unreadable");
              throw error;
            }
          },
          refreshMs: STORED_PULLS_REFRESH_MS,
          // A list that can't be read again is no list: the route says so.
          staleMs: 0,
          now,
        });
        stored.set(mint, cache);
      }
      const pulls = await cache.get();
      if (!pulls) throw new Error("The stored pulls can't be read");
      return pulls.value;
    },
    readBehind(mint) {
      // A reading that takes longer than the interval isn't joined by a second.
      if (reading.has(mint)) return;
      const last = started.get(mint);
      const since = last === undefined ? Infinity : now() - last;
      // A clock that was set back mustn't stop the readings.
      if (since >= 0 && since < READ_BEHIND_INTERVAL_MS) return;
      started.set(mint, now());
      reading.add(mint);
      try {
        deps.runAfter(async () => {
          try {
            await deps.syncToken(mint as Address);
          } catch {
            // The error could name the RPC URL: a code only.
            console.error("[market] pulls: reading failed");
          } finally {
            reading.delete(mint);
          }
        });
      } catch {
        reading.delete(mint);
        console.error("[market] pulls: reading not started");
      }
    },
  };
}

// ---------------------------------------------------------------- a token's holders

/**
 * How long a token's route waits for its holders. Past this the numbers go
 * out without the count; the read goes on, and the next answer has it.
 */
export const HOLDERS_WAIT_MS = 2_000;
/**
 * The step in which time enters a token's mark: holders that nothing else
 * has given a reason to read again are read again after this long.
 */
export const HOLDERS_STEP_MS = 5 * 60_000;

/**
 * A token's mark for its holders (holders-book.ts): a value that changes
 * whenever the holders may have. Its pool's price changes with every
 * trade; the pulls count each pull, which can end at the very price the
 * last read saw; the payouts still owed fall as the depositors get their
 * tokens after the launch; and the time, in steps of five minutes, stands
 * for what none of these shows: tokens sent from one wallet to another.
 */
export function holdersMark(
  token: Pick<TokenMarket, "sqrtPrice" | "pulls" | "unpaidTickets">,
  nowMs: number
): bigint {
  const step = BigInt(Math.max(0, Math.floor(nowMs / HOLDERS_STEP_MS)));
  return (
    (token.sqrtPrice << 96n) |
    (BigInt(token.pulls) << 64n) |
    (BigInt(token.unpaidTickets) << 32n) |
    (step & 0xffff_ffffn)
  );
}

/**
 * How many wallets hold a token, for its route: from the server's holders
 * book, asked with the token's mark. Null if the book has nothing to
 * serve, or doesn't answer within two seconds: a visitor's numbers don't
 * wait for a slow node. Never rejects.
 */
export function createHoldersCount(deps: {
  book: HoldersBook;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: HOLDERS_WAIT_MS. */
  waitMs?: number;
}): MarketTokenDependencies["holders"] {
  const now = deps.now ?? Date.now;
  return async (token) => {
    try {
      const read = await within(
        deps.book.holders({
          mint: token.mint,
          pool: token.pool,
          moved: holdersMark(token, now()),
        }),
        deps.waitMs ?? HOLDERS_WAIT_MS
      );
      return read ? read.count : null;
    } catch {
      return null;
    }
  };
}

/**
 * A live token's holders for its owner's list (my-token-handlers.ts): from
 * the same book and with the same mark as a token's route counts them, so
 * the owner's page and the token's page set off each read once between
 * them. The token is found in the server's snapshot by its mint, which
 * names its pool and what its mark is made of. `"not_listed"` where a
 * snapshot is in hand and doesn't have it yet: the list of live tokens is
 * read at most once a minute (LIVE_TOKENS_REFRESH_MS), so a token that
 * launched within the last minute isn't in it, and that is no failure (the
 * owner saw "can't be read" right after a launch, 2026-12-02). Null where
 * there is no snapshot, or the book has nothing to serve. The book gets as
 * long as it takes for its read, 10 seconds at the most: the holders are
 * what this answer is about. Never rejects.
 */
export function createOwnerHolders(deps: {
  snapshot(): Promise<ReadSnapshot | null>;
  book: HoldersBook;
  /** Default: the wall clock. */
  now?: () => number;
}): (mint: Address) => Promise<HoldersRead | "not_listed" | null> {
  const now = deps.now ?? Date.now;
  return async (mint) => {
    try {
      const snapshot = await deps.snapshot();
      if (!snapshot) return null;
      const token = snapshot.tokens.find(
        (candidate) => candidate.mint === mint
      );
      if (!token) return "not_listed";
      return await deps.book.holders({
        mint,
        pool: token.pool,
        moved: holdersMark(token, now()),
      });
    } catch {
      return null;
    }
  };
}

/**
 * A live token's holders for its public list (market-holders-handlers.ts):
 * from the same book and with the same mark as a token's route counts them
 * and an owner's list asks for them, so the three set off each read once
 * between them. The handler has found the token in the server's snapshot
 * by its number, and the token names its pool and what its mark is made
 * of. Null where the book has nothing to serve. The book gets as long as
 * its read takes, 10 seconds at the most: the holders are what this answer
 * is about. Never rejects.
 */
export function createTokenHolders(deps: {
  book: HoldersBook;
  /** Default: the wall clock. */
  now?: () => number;
}): (token: TokenMarket) => Promise<HoldersRead | null> {
  const now = deps.now ?? Date.now;
  return async (token) => {
    try {
      return await deps.book.holders({
        mint: token.mint,
        pool: token.pool,
        moved: holdersMark(token, now()),
      });
    } catch {
      return null;
    }
  };
}

// ---------------------------------------------------------------- a token's trusted sale

/**
 * What a token's route and its participants' route ask about a token whose
 * trusted sale runs (market-handlers.ts, market-participants-handlers.ts).
 */
export type SaleDependencies = Pick<
  MarketTokenDependencies,
  "listedSale" | "saleFigures" | "template" | "saleOwnerConfirmed"
> &
  Pick<MarketParticipantsDependencies, "saleParticipants" | "partyNumbers">;

/**
 * A sale as the routes ask for it, by its token's number: from the server's
 * list and the one read of the sales' figures (`createMarketSnapshots`),
 * its sale book (sale-book.ts) and the token numbers of wallets
 * (trader-numbers.ts).
 *
 * - **The owner's wallet stays here.** The list names it, the token's state
 *   is found with it, and the handlers are given neither: a sale leaves as
 *   its token's number and mint, with the chain's figures.
 * - **Nothing is read for a number the list has no sale for:** not the
 *   figures, not the participants, not the owner.
 * - **A sale's participants are asked for at the figures the route was
 *   given:** the book reads them again only where those have changed.
 * - **Whether the owner is confirmed** is told the way a trader's token
 *   number is, and a live token's owner (token-directory.ts): the wallet
 *   the chain names as the token's owner is the wallet of the member whose
 *   token number that is. False where the two don't agree, where the
 *   wallet is no member's, and while the node or the database can't be
 *   asked. Kept as trader-numbers.ts keeps a number: confirmed for good,
 *   unconfirmed for a minute, at most one read at a time, and an answer
 *   waits three seconds for it at the most.
 *
 * Nothing here rejects, as nothing it asks does.
 */
export function createSaleDependencies(deps: {
  /** The token with this number whose sale the list has as not live (`MarketSnapshots.sale`). */
  sale(number: string): Promise<ListedSale | null>;
  /** That sale's figures (`MarketSnapshots.saleFigures`). */
  saleFigures(number: string): Promise<SaleFiguresRead | null>;
  book: SaleBook;
  /** By wallet: the number of the token it owns, where that is confirmed. */
  parties: TraderNumbers;
}): SaleDependencies {
  const { book, parties } = deps;
  return {
    async listedSale(number) {
      const sale = await deps.sale(number);
      // Written out: the owner's wallet doesn't follow.
      return sale && { number: sale.number, mint: sale.mint };
    },
    saleFigures: (number) => deps.saleFigures(number),
    template: () => book.template(),
    async saleOwnerConfirmed(number) {
      const sale = await deps.sale(number);
      if (!sale) return false;
      const numbers = await parties.numbers([sale.owner]);
      // The token that wallet is confirmed to own is this one.
      return numbers.get(sale.owner) === sale.number;
    },
    async saleParticipants(number, figures) {
      const sale = await deps.sale(number);
      return sale ? book.participants(sale, figures) : null;
    },
    partyNumbers: (wallets) => parties.numbers(wallets),
  };
}

/** This server's sales: made on first use. */
let sales: SaleDependencies | undefined;

/**
 * The sale's dependencies for this server. The sales' figures are read with
 * the live tokens' snapshot's reader (`createMarketSnapshots`): every
 * listed sale's at once, at most every 5 seconds. All else that the two
 * routes ask of the node (the program's settings, a sale's tickets and the
 * depositors' token states) goes through this server's one line for its
 * RPC (chain-history.ts), and waits in it as one reader: the routes are
 * open to everyone, for every token. So however many sales are looked at,
 * Bench's own readings of its events and its pulls keep their turn in the
 * line, and the routes send no faster than the line does. It is a reader
 * of its own beside the trades': a token's trades can take dozens of
 * requests a read, and a sale's participants don't wait behind them.
 *
 * The token states are read at "confirmed", as the sale's own figures are:
 * a deposit shows once it is confirmed, and its depositor's token with it.
 */
function serverSales(): SaleDependencies {
  if (!sales) {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    const rpc = createSaleRpc(rpcUrl, asOneReader(sharedPacedSender(rpcUrl)));
    sales = createSaleDependencies({
      sale: (number) => serverMarket().sale(number),
      saleFigures: (number) => serverMarket().saleFigures(number),
      book: createSaleBook({ rpc }),
      parties: withoutTrialNumbers(
        createTraderNumbers({
          accounts: (addresses) => rpc.accounts(addresses),
          membersForWallets: (wallets) => membersForWallets(wallets),
        })
      ),
    });
  }
  return sales;
}

/** This server's stored events and readings: made on first use. */
let tokenPulls: ReturnType<typeof createTokenPulls> | undefined;
/** This server's holders book: made on first use, one for a token's route, its owner's list and its public list. */
let holdersBook: HoldersBook | undefined;
/** This server's holders' count, for a token's route: made on first use. */
let holdersCount: MarketTokenDependencies["holders"] | undefined;
/** This server's holders for an owner's list: made on first use. */
let ownerHolders:
  ((mint: Address) => Promise<HoldersRead | "not_listed" | null>) | undefined;
/** This server's holders for a token's public list: made on first use. */
let tokenHolders:
  ((token: TokenMarket) => Promise<HoldersRead | null>) | undefined;

/** The one holders book this server has (holders-book.ts). */
function serverHoldersBook(): HoldersBook {
  holdersBook ??= createHoldersBook({
    rpc: createHoldersRpc(serverEnv.SOLANA_RPC_URL),
  });
  return holdersBook;
}

/**
 * A token's route's dependencies for this server. `after` is Next's, from
 * the route: it keeps the server at a reading once the answer is out.
 */
export function marketTokenDependencies(
  after: (task: () => Promise<void>) => void
): MarketTokenDependencies {
  tokenPulls ??= createTokenPulls({
    storedPulls: (mint) => createTokenEventStore().pulls(mint, PULLS_LISTED),
    syncToken: (mint) => syncLiveToken(mint, READ_BEHIND_LIMITS),
    runAfter: after,
  });
  holdersCount ??= createHoldersCount({ book: serverHoldersBook() });
  const sale = serverSales();
  return {
    ...marketDependencies,
    ...tokenPulls,
    holders: holdersCount,
    chartReady: ({ pool, launchedAt }) =>
      sharedFirstCandles().ready(pool, launchedAt),
    listedSale: sale.listedSale,
    saleFigures: sale.saleFigures,
    template: sale.template,
    saleOwnerConfirmed: sale.saleOwnerConfirmed,
  };
}

/**
 * The participants route's dependencies for this server: the same sales as
 * a token's route asks, so a page that asks both sets off each read once.
 */
export function marketParticipantsDependencies(): MarketParticipantsDependencies {
  const sale = serverSales();
  return {
    snapshot: marketDependencies.snapshot,
    solUsd: marketDependencies.solUsd,
    listedSale: sale.listedSale,
    saleFigures: sale.saleFigures,
    saleParticipants: sale.saleParticipants,
    partyNumbers: sale.partyNumbers,
  };
}

/**
 * What an owner's list of holders takes from the market's side
 * (my-token-runtime.ts), for this server: a live token's holders from the
 * server's one holders book, as a token's route reads them, and the token
 * numbers of wallets from the same reading as a sale's participants'
 * (trader-numbers.ts), so a depositor told there is told here too. Neither
 * reads a session or knows whose token it is: the owner's route says that.
 */
export function ownerHoldersDependencies(): {
  holders(mint: Address): Promise<HoldersRead | "not_listed" | null>;
  partyNumbers(
    wallets: readonly Address[]
  ): Promise<ReadonlyMap<string, number>>;
} {
  ownerHolders ??= createOwnerHolders({
    snapshot: marketDependencies.snapshot,
    book: serverHoldersBook(),
  });
  return {
    holders: ownerHolders,
    partyNumbers: serverSales().partyNumbers,
  };
}

/**
 * The public holders route's dependencies for this server: a live token's
 * holders from the server's one holders book, asked with the mark a
 * token's route counts them with, so a page that asks both sets off each
 * read once; and the token numbers of wallets from the same reading as a
 * sale's participants' and an owner's list (trader-numbers.ts), so a
 * wallet told there is told here too. Like every market route's, they read
 * no session.
 */
export function marketHoldersDependencies(): MarketHoldersDependencies {
  tokenHolders ??= createTokenHolders({ book: serverHoldersBook() });
  return {
    snapshot: marketDependencies.snapshot,
    holders: tokenHolders,
    partyNumbers: serverSales().partyNumbers,
  };
}

// ---------------------------------------------------------------- an owner's connections

/**
 * How often an owner's list of connections is read again: as often as the
 * counts (token-directory.ts), whose mark it is counted up to.
 */
export const CONNECTION_LIST_REFRESH_MS = CONNECTION_COUNTS_REFRESH_MS;
/** After a read that failed and left no list to serve, the next one: as for the counts. */
export const CONNECTION_LIST_RETRY_MS = CONNECTION_COUNTS_RETRY_MS;
/** How long a list is served while the reads after it fail, from when it was read. */
export const CONNECTION_LIST_STALE_MS = 10 * 60_000;
/** How long the database gets for one read: as long as for the counts. */
export const CONNECTION_LIST_TIMEOUT_MS = DIRECTORY_READ_TIMEOUT_MS;
/** How many owners' lists a server keeps: those asked for last. */
export const CONNECTION_LISTS_KEPT = 1_000;

/**
 * Owners' connections for the public route (market-connections-handlers.ts),
 * kept per owner: the token numbers of the people each is connected with,
 * and how many (connections.ts: connectionNumbers).
 *
 * - An owner's list is read when it is first asked for, and again at most
 *   every minute, however many ask: the counts are read every minute too
 *   (token-directory.ts), and both are counted up to the database's last
 *   10-minute mark, so they move together. One read per owner in flight,
 *   and whoever asks meanwhile waits for it.
 * - The database gets 3 seconds. A read that fails is logged as one line,
 *   never with its error's text. The list read before it is served for up
 *   to 10 minutes from its read: connections are never removed, so it can
 *   only lack the newest. With nothing to serve, the next read is tried
 *   15 seconds later.
 * - At most 1,000 owners' lists are kept: the one asked for longest ago
 *   goes first, and is read anew if it is asked for again.
 *
 * Kept by Bench's id for the owner, in memory, per server instance; the
 * route sends none of it but the numbers. Never rejects.
 */
export function createConnectionLists(deps: {
  /** The member's connections up to the mark (connections.ts: connectionNumbers). */
  read(
    memberId: string
  ): Promise<{ total: number; numbers: readonly number[] }>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: CONNECTION_LIST_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): MarketConnectionsDependencies["connectionNumbers"] {
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? CONNECTION_LIST_TIMEOUT_MS;
  /** By owner, the one asked for longest ago first. */
  const lists = new Map<string, CachedRead<ConnectionsRead>>();
  const listOf = (memberId: string): CachedRead<ConnectionsRead> =>
    createCachedRead({
      async read() {
        const readAt = Math.floor(now() / 1000);
        try {
          const { total, numbers } = await within(
            deps.read(memberId),
            readTimeoutMs
          );
          return { readAt, total, numbers };
        } catch (error) {
          console.error("[market] connection-lists: unreadable");
          throw error;
        }
      },
      refreshMs: CONNECTION_LIST_REFRESH_MS,
      retryMs: CONNECTION_LIST_RETRY_MS,
      staleMs: CONNECTION_LIST_STALE_MS,
      now: deps.now,
    });
  return async (memberId) => {
    const list = lists.get(memberId) ?? listOf(memberId);
    // To the back: asked for last.
    lists.delete(memberId);
    lists.set(memberId, list);
    for (const oldest of lists.keys()) {
      if (lists.size <= CONNECTION_LISTS_KEPT) break;
      lists.delete(oldest);
    }
    return (await list.get())?.value ?? null;
  };
}

/** This server's owners' connections: made on first use. */
let connectionLists:
  MarketConnectionsDependencies["connectionNumbers"] | undefined;

/**
 * The public connections route's dependencies for this server: the live
 * tokens' owners from the server's one token directory, the same that says
 * `ownerConfirmed` and counts the owners' connections on every market
 * route, and each owner's list as this server keeps it. Like every market
 * route's, they read no session.
 */
export function marketConnectionsDependencies(): MarketConnectionsDependencies {
  connectionLists ??= createConnectionLists({
    read: (memberId) => connectionNumbers(memberId),
  });
  return { owners: tokenOwners, connectionNumbers: connectionLists };
}

// ---------------------------------------------------------------- the leaderboard

/**
 * Where this server's leaderboard comes from (leaderboard-runtime.ts), public
 * chain data all of it:
 * - the live tokens and their prices: the market's snapshot;
 * - every token's owner on the chain: the market's list (`owners`), and the
 *   numbers Bench confirms of them: the sales' reading of token numbers
 *   (trader-numbers.ts), which a sale's participants and an owner's holders
 *   ask too, so a wallet told there is told here;
 * - a live token's holders: the server's one holders book, asked with the
 *   token's mark as a token's route and an owner's list ask it, so the three
 *   set off each read once between them;
 * - above `LEADERBOARD_LIVE_TOKENS` live tokens, what the holders job stored
 *   (token-holders-store.ts) instead;
 * - every deposit above 0 (launch-chain.ts: listDeposits), each request
 *   given up after the time the ranking waits for them, so that none stays
 *   open after nobody waits for it. Deposits into the sale of one of
 *   Bench's own trial tokens are left out while those are hidden
 *   (trial-filter.ts), as the tokens themselves are from the snapshot and
 *   the list of owners.
 * scripts/leaderboard-devnet.ts asks the same sources, both ways.
 */
export function serverLeaderboardSources(): LeaderboardDeps {
  return {
    snapshot: () => serverMarket().snapshot(),
    owners: () => serverMarket().owners(),
    confirmedNumbers: (wallets) => serverSales().partyNumbers(wallets),
    liveHolders: (token) =>
      serverHoldersBook().holders({
        mint: token.mint,
        pool: token.pool,
        moved: holdersMark(token, Date.now()),
      }),
    storedHolders: (mints) => createTokenHoldersStore().read(mints),
    async deposits() {
      const [deposits] = await Promise.all([
        listDeposits(
          serverEnv.SOLANA_RPC_URL,
          BENCH_PROGRAM_ADDRESS,
          givenUpAfter(LEADERBOARD_SOURCE_TIMEOUT_MS)
        ),
        // The filter knows the trial tokens' mints from the list of sales:
        // no deposit is passed on before one has been read. Without any
        // list there is no ranking either (leaderboard-runtime.ts).
        serverMarket().owners(),
      ]);
      return serverTrialFilter().deposits(deposits);
    },
    liveTokensAtMost: serverEnv.LEADERBOARD_LIVE_TOKENS,
  };
}

/** Sends a request at once, and gives it up after `ms`. */
function givenUpAfter(ms: number): PacedSender {
  return (request) => request(AbortSignal.timeout(ms));
}

/** This server's leaderboard: made on first use. */
let leaderboard: ReturnType<typeof createLeaderboard> | undefined;

/** The leaderboard routes' dependencies for this server. */
export function marketLeaderboardDependencies(): LeaderboardDependencies {
  leaderboard ??= createLeaderboard(serverLeaderboardSources());
  return {
    ranking: leaderboard.ranking,
    solUsd: marketDependencies.solUsd,
  };
}

// ---------------------------------------------------------------- a token's trades

/**
 * A token's mark for its trades (pool-trades.ts): a value that changes
 * whenever its pool has been traded on, and never comes back to one it had.
 * - The pool's count of the fees it has taken (market-chain.ts:
 *   feesTaken) only grows, with every trade that pays a fee.
 * - The price and the pulls stand beside it: a price can come back to
 *   where it was (a buy and a sale of what it brought; a buy and the
 *   owner's pull), which is why they alone wouldn't do.
 * No time enters it: the reader reads a token again and again for a while
 * after its mark has changed, and a mark that changed by the clock would
 * keep it reading for good.
 */
export function tradesMark(
  token: Pick<TokenMarket, "feesTaken" | "sqrtPrice" | "pulls">
): bigint {
  // The price is a u128 and the pulls a u32: each has its own bits.
  return (
    (token.feesTaken << 160n) | (token.sqrtPrice << 32n) | BigInt(token.pulls)
  );
}

/** This server's trades and its traders' token numbers: made on first use. */
let tradesReading: { trades: PoolTrades; traders: TraderNumbers } | undefined;

/**
 * The trades route's dependencies for this server. All that the route asks
 * of the node, the trades and the traders' token states, goes through this
 * server's one line for its RPC (chain-history.ts), and waits in it as one
 * reader: the route is open to everyone, and what it reads grows with what
 * anyone puts on a pool's list. So however many tokens' trades are being
 * read, Bench's own readings of its events and its pulls keep their turn
 * in the line, and the route sends no faster than the line does.
 */
export function marketTradesDependencies(): MarketTradesDependencies {
  if (!tradesReading) {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    const history = createChainHistory(
      rpcUrl,
      asOneReader(sharedPacedSender(rpcUrl))
    );
    tradesReading = {
      trades: createPoolTrades({ history }),
      // The token states are read as final, as the trades are: a trade is
      // listed once it is final, and whatever its trader owned by then is
      // final too.
      traders: withoutTrialNumbers(
        createTraderNumbers({
          accounts: (addresses) => history.accounts(addresses),
          membersForWallets: (wallets) => membersForWallets(wallets),
        })
      ),
    };
  }
  const { trades, traders } = tradesReading;
  return {
    snapshot: marketDependencies.snapshot,
    newest: (token) =>
      trades.newest({
        mint: token.mint,
        pool: token.pool,
        moved: tradesMark(token),
      }),
    before: (token, cursor) =>
      trades.before({ mint: token.mint, pool: token.pool }, cursor),
    traderNumbers: (wallets) => traders.numbers(wallets),
  };
}
