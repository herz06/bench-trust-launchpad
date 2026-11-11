import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type { KnownPerson } from "../identity/types";
import type { ChartSource } from "../market/types";
import { createCachedRead, type CachedRead } from "./cached-read";
import {
  asOneReader,
  createChainHistory,
  sharedPacedSender,
} from "./chain-history";
import { connectionCounts } from "./connections";
import {
  createHoldersBook,
  createHoldersRpc,
  type HoldersBook,
} from "./holders-book";
import { serverEnv, type Cluster } from "./env";
import { listSalesInPhase, type SaleSummary } from "./launch-chain";
import { readMarketSnapshot, type TokenMarket } from "./market-chain";
import type {
  MarketHandlerDependencies,
  MarketTokenDependencies,
  ReadSnapshot,
} from "./market-handlers";
import {
  readPublicPeople,
  type PublicPeopleDependencies,
} from "./people-handlers";
import type { MarketTradesDependencies } from "./market-trades-handlers";
import { createPoolTrades, type PoolTrades } from "./pool-trades";
import { createSolUsdSource, type SolUsdSource } from "./sol-usd";
import { createAccountReader, type AccountReader } from "./token-chain";
import {
  createTokenDirectory,
  type TokenDirectory,
  type TokenOwners,
} from "./token-directory";
import { syncLiveToken } from "./token-events-runtime";
import { createTraderNumbers, type TraderNumbers } from "./trader-numbers";
import { createTokenEventStore } from "./token-events-store";
import type { StoredTokenEvent } from "./token-events-types";
import { publicPeople } from "./visibility";
import { membersForWallets } from "./wallets";
import { within } from "./within";

/**
 * The market routes' dependencies from the server's settings: the chain on
 * SOLANA_RPC_URL (it may carry an API key: never log it or its errors), the
 * SOL/USD rate from Birdeye with BIRDEYE_API_KEY (a secret too), and the one
 * snapshot of every live token that both routes answer from.
 *
 * The snapshot is kept here so that the server's RPC is asked the same
 * whether one person looks or a thousand:
 * - the list of live tokens is read again at most every 60 seconds (a search
 *   through the program's accounts, the costly part; it changes only when a
 *   token launches);
 * - their numbers at most every 5 seconds (a few requests per hundred
 *   tokens);
 * - one read is in flight at a time, and whoever asks meanwhile waits for it.
 * In memory, so per server instance, like the rate limits.
 *
 * The one figure that isn't the chain's, how many people a token's owner is
 * connected with, comes from the server's token directory
 * (token-directory.ts), which is made here over the same snapshot and list.
 */

/**
 * Where each cluster's token charts come from (app/lib/market/types.ts):
 * Birdeye's embedded widget where Birdeye follows the cluster, nowhere where
 * it doesn't. Birdeye knows neither a local chain nor devnet. A cluster
 * added to `CLUSTERS` has to be given its source here, or this doesn't
 * compile: mainnet's is "birdeye".
 */
export const CHART_SOURCES: Record<Cluster, ChartSource> = {
  localnet: "none",
  devnet: "none",
};

/** The least time between two reads of the list of live tokens. */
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
};

/**
 * The server's snapshot over a chain reader and a lister of the live tokens
 * (launch-chain.ts: listSalesInPhase); tests pass their own.
 *
 * - A list that can't be read again doesn't stop the numbers: the tokens
 *   listed last are read on, however old that list is. A token never stops
 *   being live, so an old list only lacks the newest tokens, and every
 *   token's own accounts are read each time anyway. Without any list there
 *   is no snapshot, and the list is tried again with the next one, 5
 *   seconds later.
 * - What fails is logged as a code, once per failed read, and tokens that a
 *   snapshot left out whenever their count changes. No error's text is
 *   logged: it could name the RPC URL.
 */
export function createMarketSnapshots(deps: {
  reader: Pick<AccountReader, "getAccounts">;
  listLiveTokens(): Promise<LiveToken[]>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: Bench's program. */
  programAddress?: Address;
  /** Default: MARKET_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): MarketSnapshots {
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? MARKET_READ_TIMEOUT_MS;
  const liveTokens = createCachedRead({
    async read() {
      try {
        return await within(deps.listLiveTokens(), readTimeoutMs);
      } catch (error) {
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
      const live = await liveTokens.get();
      // The list's own failure is logged above.
      if (!live) throw new Error("The live tokens can't be listed");
      let snapshot: ReadSnapshot;
      try {
        snapshot = {
          ...(await within(
            readMarketSnapshot({
              reader: deps.reader,
              listLiveTokens: async () => live.value,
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
  return {
    async snapshot() {
      return (await snapshots.get())?.value ?? null;
    },
    async liveTokens() {
      return (await liveTokens.get())?.value ?? null;
    },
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
      listLiveTokens: () => listSalesInPhase(rpcUrl, SalePhase.Live),
    });
    market = {
      ...snapshots,
      solUsd: createSolUsdSource({ apiKey: serverEnv.BIRDEYE_API_KEY }),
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
  chart: () => CHART_SOURCES[serverEnv.SOLANA_CLUSTER],
  connections: () => serverMarket().directory.connections(),
  async confirmedOwners() {
    const owners = await serverMarket().directory.owners();
    return owners ? new Set(owners.members.keys()) : null;
  },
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
 * database at most every 15 seconds, with one read in flight. A profile
 * that is public stays public, so if a read fails the last list is served
 * while it is younger than a minute: it can only lack the newest.
 */
export function createPublicPeople(deps: {
  /** The profiles as the route lists them (people-handlers.ts: readPublicPeople). */
  read(): Promise<KnownPerson[]>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: PUBLIC_PEOPLE_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): PublicPeopleDependencies {
  const profiles = createCachedRead({
    async read() {
      try {
        return await within(
          deps.read(),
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
      return (await profiles.get())?.value ?? null;
    },
  };
}

/** This server's public profiles: made on first use. */
let publicProfiles: PublicPeopleDependencies | undefined;

/**
 * `GET /api/market/people`'s dependencies for this server. Like every
 * market route's, they read no session: the list is the same for everyone.
 */
export const publicPeopleDependencies: PublicPeopleDependencies = {
  people() {
    publicProfiles ??= createPublicPeople({
      read: () =>
        readPublicPeople({
          owners: tokenOwners,
          publicPeople: (pulled) => publicPeople(pulled),
        }),
    });
    return publicProfiles.people();
  },
};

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

/** This server's stored events and readings: made on first use. */
let tokenPulls: ReturnType<typeof createTokenPulls> | undefined;
/** This server's holders: made on first use. */
let holdersCount: MarketTokenDependencies["holders"] | undefined;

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
  holdersCount ??= createHoldersCount({
    book: createHoldersBook({
      rpc: createHoldersRpc(serverEnv.SOLANA_RPC_URL),
    }),
  });
  return { ...marketDependencies, ...tokenPulls, holders: holdersCount };
}

// ---------------------------------------------------------------- a token's trades

/**
 * A token's mark for its trades (pool-trades.ts): a value that changes
 * whenever its pool has been traded on, and never comes back to one it had.
 * - The pool's count of the fees it has taken only grows, with every trade
 *   that pays a fee. Held against the recorded trades of the real DAMM v2
 *   (quote.vectors.json): it grew with each of the 233 that brought the
 *   trader anything.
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
      traders: createTraderNumbers({
        accounts: (addresses) => history.accounts(addresses),
        membersForWallets: (wallets) => membersForWallets(wallets),
      }),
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
