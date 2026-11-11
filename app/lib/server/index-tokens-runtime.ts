import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import { decodeDammPool } from "../damm-pool";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import { createChainHistory, type ChainHistory } from "./chain-history";
import { serverEnv } from "./env";
import type { IndexDependencies } from "./index-tokens";
import {
  listSalesInPhase,
  readLaunchRecord,
  readLaunchSettings,
} from "./launch-chain";
import { benchEventsOf } from "./program-actions";
import { checkPull, pullVerdict } from "./pull-watch";
import { createAccountReader } from "./token-chain";
import { readFinalizedLaunch } from "./token-events-runtime";
import { createTokenEventStore } from "./token-events-store";
import type { TokenEventStore } from "./token-events-types";
import {
  REVIEWED_TRANSACTIONS,
  VALIDATOR_BLOCKLIST,
} from "./validator-blocklist";

/**
 * What the reader of Bench's events and the pull watch run on, from the
 * server's settings: the chain's finalized history on SOLANA_RPC_URL (it may
 * carry an API key: never log it or its errors) and Bench's database. No
 * key: nothing is sent.
 */

export type IndexRuntimeOptions = {
  /** Default: SOLANA_RPC_URL. */
  rpcUrl?: string;
  /** Default: the tables of migration 0009 in Bench's database. */
  store?: TokenEventStore;
  /** The most transactions one pull's check reads. Default: the watch's own (pull-watch.ts). */
  checkLimit?: number;
};

/** A DAMM v2 pool's token vault and wrapped-SOL vault at "finalized"; null if it can't be read. */
export async function readFinalizedVaults(
  history: Pick<ChainHistory, "account">,
  pool: Address
): Promise<{ tokenVault: Address; solVault: Address } | null> {
  const account = await history.account(pool);
  if (!account || account.owner !== DAMM_V2_PROGRAM_ADDRESS) return null;
  try {
    // Token A is always Bench's token, token B wrapped SOL
    // (docs/token-order-requirement.md).
    const { tokenAVault, tokenBVault } = decodeDammPool(account.data);
    return { tokenVault: tokenAVault, solVault: tokenBVault };
  } catch {
    return null;
  }
}

/** The job's dependencies (scripts/index-tokens.ts). */
export async function createIndexDependencies(
  options: IndexRuntimeOptions & { print(line: string): void }
): Promise<IndexDependencies> {
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  const history = createChainHistory(rpcUrl);
  // Bench's payer as the settings name it now: a pull it paid for came
  // through Bench's relay. A pull paid by an earlier payer reads as one that
  // didn't, and is judged over the whole context: the careful side.
  const confirmed = createAccountReader(rpcUrl);
  const settings = await readLaunchSettings(confirmed);
  if (!settings) throw new Error("Bench's global settings can't be read");
  const benchPayer = settings.benchPayer;
  return {
    listLiveTokens: () => listSalesInPhase(rpcUrl, SalePhase.Live),
    async launchRecord(mint) {
      const launch = await readFinalizedLaunch(history, mint);
      if (launch) return launch;
      // The live tokens are listed at "confirmed", a few seconds ahead of
      // "finalized": a launch that young has its record there already.
      return (await readLaunchRecord(confirmed, mint)) ? "not-final" : null;
    },
    poolVaults: (pool) => readFinalizedVaults(history, pool),
    rpc: history,
    store: options.store ?? createTokenEventStore(),
    checkPull: (pull) =>
      checkPull(
        {
          rpc: history,
          benchEvents: async (transaction, mint) =>
            benchEventsOf(transaction, { mint }),
          benchPayer,
        },
        pull,
        options.checkLimit === undefined
          ? {}
          : { maxTransactions: options.checkLimit }
      ),
    verdictOf: (check, pull) => pullVerdict(check, pull),
    blocklist: VALIDATOR_BLOCKLIST,
    reviewed: REVIEWED_TRANSACTIONS,
    now: () => BigInt(Math.floor(Date.now() / 1000)),
    print: options.print,
  };
}
