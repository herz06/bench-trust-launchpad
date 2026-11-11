import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type { ChartSource } from "../market/types";
import { createCachedRead, type CachedRead } from "./cached-read";
import { serverEnv, type Cluster } from "./env";
import { listSalesInPhase, type SaleSummary } from "./launch-chain";
import { readMarketSnapshot } from "./market-chain";
import type {
  MarketHandlerDependencies,
  MarketTokenDependencies,
  ReadSnapshot,
} from "./market-handlers";
import { createSolUsdSource, type SolUsdSource } from "./sol-usd";
import { createAccountReader, type AccountReader } from "./token-chain";
import { syncLiveToken } from "./token-events-runtime";
import { createTokenEventStore } from "./token-events-store";
import type { StoredTokenEvent } from "./token-events-types";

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

export type MarketSnapshots = {
  /**
   * The snapshot of every live token, read again first if it is 5 seconds
   * old, with the time its read began. If that read fails, the last one
   * while it is younger than 60 seconds; null if there is none. Never
   * rejects.
   */
  snapshot(): Promise<ReadSnapshot | null>;
};

/** `read`'s value, or a rejection once `timeoutMs` have passed. What `read` brings after that is dropped. */
function within<T>(read: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
  });
  // The read left behind mustn't end as an unhandled rejection.
  read.catch(() => {});
  return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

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
  listLiveTokens(): Promise<Pick<SaleSummary, "number" | "mint">[]>;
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
  };
}

/** This server's snapshot and SOL/USD rate: made on first use, so importing this module never needs the settings. */
let market: (MarketSnapshots & { solUsd: SolUsdSource }) | undefined;

function serverMarket() {
  if (!market) {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    market = {
      ...createMarketSnapshots({
        reader: createAccountReader(rpcUrl),
        listLiveTokens: () => listSalesInPhase(rpcUrl, SalePhase.Live),
      }),
      solUsd: createSolUsdSource({ apiKey: serverEnv.BIRDEYE_API_KEY }),
    };
  }
  return market;
}

/** The market routes' dependencies for this server. */
export const marketDependencies: MarketHandlerDependencies = {
  snapshot: () => serverMarket().snapshot(),
  solUsd: () => serverMarket().solUsd.rate(),
  chart: () => CHART_SOURCES[serverEnv.SOLANA_CLUSTER],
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

/** This server's stored events and readings: made on first use. */
let tokenPulls: ReturnType<typeof createTokenPulls> | undefined;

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
  return { ...marketDependencies, ...tokenPulls };
}
