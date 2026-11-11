import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type { ChartSource } from "../market/types";
import { createCachedRead } from "./cached-read";
import { serverEnv, type Cluster } from "./env";
import { listSalesInPhase, type SaleSummary } from "./launch-chain";
import { readMarketSnapshot } from "./market-chain";
import type {
  MarketHandlerDependencies,
  ReadSnapshot,
} from "./market-handlers";
import { createSolUsdSource, type SolUsdSource } from "./sol-usd";
import { createAccountReader, type AccountReader } from "./token-chain";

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
