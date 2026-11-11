import "server-only";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  LAUNCH_RECORD_DISCRIMINATOR,
} from "../../generated/bench";
import { createChainHistory, type ChainHistory } from "./chain-history";
import { serverEnv } from "./env";
import { findLaunchRecordAddress } from "./launch-chain";
import { syncTokenEvents, type TokenSyncReport } from "./token-events";
import { createTokenEventStore } from "./token-events-store";
import type { TokenEventStore } from "./token-events-types";

/**
 * Reading one live token's events on this server (token-events.ts): the
 * chain's finalized history on SOLANA_RPC_URL (it may carry an API key:
 * never log it or its errors) and Bench's database. No key: nothing is sent.
 *
 * The job reads every token this way (index-tokens-runtime.ts). A token's
 * market route starts the same reading for its own token when the chain
 * counts a pull that isn't stored yet (market-runtime.ts).
 */

/** A live token's launch record at "finalized", as far as the reader and the job read it. */
export type FinalizedLaunch = {
  /** The launch record's own address: every instruction of Bench's on the token names it. */
  address: Address;
  pool: Address;
  pulls: number;
  /** Unix seconds of the last pull, by the program's clock; null before the first. */
  lastPullAt: bigint | null;
  restartPending: boolean;
  /**
   * Unix seconds of the launch, by the program's clock: the time of the
   * block whose transaction created the record.
   */
  launchedAt: bigint;
};

/** A live token's launch record at "finalized"; null if it isn't there or isn't Bench's. */
export async function readFinalizedLaunch(
  history: Pick<ChainHistory, "account">,
  mint: Address
): Promise<FinalizedLaunch | null> {
  const address = await findLaunchRecordAddress(mint);
  const account = await history.account(address);
  if (
    !account ||
    account.owner !== BENCH_PROGRAM_ADDRESS ||
    account.data.length !== getLaunchRecordSize() ||
    !LAUNCH_RECORD_DISCRIMINATOR.every((byte, at) => account.data[at] === byte)
  )
    return null;
  const record = getLaunchRecordDecoder().decode(account.data);
  return {
    address,
    pool: record.pool,
    pulls: record.pulls,
    lastPullAt: record.pulls === 0 ? null : record.lastPullAt,
    restartPending: record.restartPending,
    launchedAt: record.launchedAt,
  };
}

/**
 * Reads one live token's new events into the database. Null if the token
 * isn't live.
 */
export async function syncLiveToken(
  mint: Address,
  options: {
    /** Default: SOLANA_RPC_URL. */
    rpcUrl?: string;
    /** Default: the tables of migration 0009 in Bench's database. */
    store?: TokenEventStore;
    /** The most requests for transactions and blocks in this reading. Default: the reader's own. */
    maxTransactions?: number;
    /** The most entries of the token's list this reading looks at. Default: no limit. */
    maxListed?: number;
    /** The most whole blocks this reading asks for. Default: no limit. */
    maxBlocks?: number;
  } = {}
): Promise<TokenSyncReport | null> {
  const history = createChainHistory(
    options.rpcUrl ?? serverEnv.SOLANA_RPC_URL
  );
  const launch = await readFinalizedLaunch(history, mint);
  if (!launch) return null;
  let asked = false;
  return await syncTokenEvents(
    {
      rpc: history,
      store: options.store ?? createTokenEventStore(),
      // Read above, before the token's transactions are listed; if a check
      // fails, as it is by then.
      launchCounts: async () => {
        if (asked) return await readFinalizedLaunch(history, mint);
        asked = true;
        return launch;
      },
      maxTransactions: options.maxTransactions,
      maxListed: options.maxListed,
      maxBlocks: options.maxBlocks,
    },
    { mint, launchRecord: launch.address }
  );
}
