import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import { decodeDammPool } from "../damm-pool";
import { decodeDlmmPool } from "../dlmm/accounts";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  createChainHistory,
  withReadCache,
  type ChainHistory,
} from "./chain-history";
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
  /** The most requests for transactions and blocks a run makes for one token. Default: the reader's own (token-events.ts). */
  readLimit?: number;
  /**
   * The most transactions one pull's check reads; the most entries of the
   * pool's list it looks at rises with it. Default: the watch's own
   * (pull-watch.ts).
   */
  checkLimit?: number;
};

/** A pool's two vaults: the one that holds the token, and the one that holds its wrapped SOL. */
type PoolVaults = { tokenVault: Address; solVault: Address };

/** What reads the two vaults out of a pool account's data; it throws for data that isn't a pool's. */
type PoolVaultsReader = (data: Uint8Array) => PoolVaults;

/** A DAMM v2 pool's two vaults. */
const dammPoolVaults: PoolVaultsReader = (data) => {
  // Token A is always Bench's token, token B wrapped SOL
  // (docs/token-order-requirement.md).
  const { tokenAVault, tokenBVault } = decodeDammPool(data);
  return { tokenVault: tokenAVault, solVault: tokenBVault };
};

/**
 * A DLMM Pro pool's two accounts: its reserve of the token (X) and its
 * reserve of wrapped SOL (Y). Bench's program creates the pool that way and
 * refuses a pool of other tokens in every instruction after
 * (app/lib/dlmm/pool.ts); one whose Y isn't wrapped SOL is no pool here.
 */
const dlmmPoolVaults: PoolVaultsReader = (data) => {
  const { tokenYMint, reserveX, reserveY } = decodeDlmmPool(data);
  if (tokenYMint !== WSOL_MINT_ADDRESS)
    throw new Error("A DLMM Pro pool of another token than wrapped SOL");
  return { tokenVault: reserveX, solVault: reserveY };
};

/**
 * Each AMM's reader, by the program that owns the pool's account: a pool
 * account is its AMM's own, so its owner says which AMM's layout its data
 * has.
 */
const POOL_VAULTS_BY_OWNER: ReadonlyMap<Address, PoolVaultsReader> = new Map<
  Address,
  PoolVaultsReader
>([
  [DAMM_V2_PROGRAM_ADDRESS, dammPoolVaults],
  [DLMM_PRO_PROGRAM_ADDRESS, dlmmPoolVaults],
]);

/**
 * A pool's token vault and wrapped-SOL vault at "finalized", on whichever
 * AMM the pool's account belongs to; null if it can't be read, or isn't a
 * pool of an AMM Bench's tokens are on.
 */
export async function readFinalizedVaults(
  history: Pick<ChainHistory, "account">,
  pool: Address
): Promise<PoolVaults | null> {
  const account = await history.account(pool);
  if (!account) return null;
  const vaultsOf = POOL_VAULTS_BY_OWNER.get(account.owner);
  if (!vaultsOf) return null;
  try {
    return vaultsOf(account.data);
  } catch {
    return null;
  }
}

/**
 * The job's dependencies (scripts/index-tokens.ts). Nothing is read from
 * the chain or the database to make them: a report, which reads only the
 * database, works while the RPC is down.
 */
export function createIndexDependencies(
  options: IndexRuntimeOptions & { print(line: string): void }
): IndexDependencies {
  const rpcUrl = options.rpcUrl ?? serverEnv.SOLANA_RPC_URL;
  // One run: a transaction or a block many tokens' lists name is asked for
  // once.
  const history = withReadCache(createChainHistory(rpcUrl));
  const confirmed = createAccountReader(rpcUrl);
  // Bench's payer as the settings name it now, read when the first pull is
  // checked: a pull it paid for came through Bench's relay. A pull paid by
  // an earlier payer reads as one that didn't, and is judged over the whole
  // context: the careful side.
  let payer: Promise<Address> | undefined;
  const benchPayer = (): Promise<Address> => {
    payer ??= readLaunchSettings(confirmed).then((settings) => {
      if (!settings) throw new Error("Bench's global settings can't be read");
      return settings.benchPayer;
    });
    // Settings that couldn't be read are read again for the next pull.
    payer.catch(() => {
      payer = undefined;
    });
    return payer;
  };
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
    checkPull: async (pull) =>
      checkPull(
        {
          rpc: history,
          benchEvents: async (transaction, mint) =>
            benchEventsOf(transaction, { mint }),
          benchPayer: await benchPayer(),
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
    maxTransactions: options.readLimit,
  };
}
