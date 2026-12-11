/**
 * What a page reads from the chain so a pull is ready before the owner
 * decides (docs/creator-withdrawal-model.md, Pull without warning 3: the
 * browser builds the pull "from the pool data the token page already
 * loads"): the owner's token, its launch record with the pool, the owner's
 * pull keys with their counter, a recent blockhash, the chain's clock, and
 * the owner's wallet: what it holds against what it must keep (it pays the
 * pull's fee and tip), and whether it is still a plain wallet, the only
 * kind the program pays a pull into (../chain/plain-wallet.ts); and
 * Bench's payer as the program's settings name it, the only key that may
 * lend the pull's rent (../chain/global.ts; the second review's H-37).
 *
 *   loadPullInput(reader, config, owner) → { status: "ready", input } | …
 *
 * A page calls this when it loads and again every so often (a blockhash
 * lasts about a minute, and the counter moves with every pull and key
 * change), for whoever is looking at it: never at the moment the owner
 * presses the button. It asks the browser's RPC only, never Bench.
 *
 * The reader is a parameter, so tests pass their own. No server-only code.
 */
import {
  address,
  createSolanaRpc,
  getAddressEncoder,
  getBase64Encoder,
  getI64Decoder,
  getProgramDerivedAddress,
  type Address,
  type Blockhash,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  DLMM_POOL_DISCRIMINATOR,
  findPullKeysPda,
  findTokenStatePda,
  getDlmmPoolDecoder,
  getDlmmPoolSize,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  getPullKeysDecoder,
  getPullKeysSize,
  getTokenStateDecoder,
  getTokenStateSize,
  LAUNCH_RECORD_DISCRIMINATOR,
  LAUNCH_SEED,
  PULL_KEYS_DISCRIMINATOR,
  SalePhase,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import { RetiredTokenError, venueOf } from "../amm/venue";
import { readGlobalBenchPayer } from "../chain/global";
import { isPlainWallet } from "../chain/plain-wallet";
import { decodeDlmmPool, type DlmmPool } from "../dlmm/accounts";
import {
  dlmmPoolAccountsOf,
  findDlmmPoolRecordAddress,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import {
  dlmmSwitchedOff,
  isDlmmActionSwitchedOff,
} from "../dlmm/circuit-breaker";
import { dlmmPoolOpened, dlmmPoolPaused } from "../dlmm/pool";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import type { PullInput, PullKeysState, PullPageConfig } from "./client";

/** What the loader asks the browser's RPC; tests replace it. */
export type PullChainReader = {
  /** An account's owner, lamports and data at "confirmed"; null if nothing lives there. */
  account(
    address: Address
  ): Promise<{ owner: Address; lamports: bigint; data: Uint8Array } | null>;
  /** A recent blockhash at "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }>;
  /** The rent minimum of an account without data, a wallet's, on this cluster. */
  walletMinimum(): Promise<bigint>;
};

/** The reader for the browser's RPC URL (the public one of the page's config). */
export function createPullChainReader(rpcUrl: string): PullChainReader {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async account(address) {
      const { value } = await rpc
        .getAccountInfo(address, {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send();
      if (!value) return null;
      return {
        owner: value.owner,
        lamports: BigInt(value.lamports),
        data: new Uint8Array(getBase64Encoder().encode(value.data[0])),
      };
    },
    async latestBlockhash() {
      const { value } = await rpc
        .getLatestBlockhash({ commitment: "confirmed" })
        .send();
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    async walletMinimum() {
      return BigInt(
        await rpc
          .getMinimumBalanceForRentExemption(0n, { commitment: "confirmed" })
          .send()
      );
    },
  };
}

/** The Clock sysvar: its account, owned by the sysvar program, 40 bytes. */
const CLOCK_SYSVAR = address("SysvarC1ock11111111111111111111111111111111");
const SYSVAR_PROGRAM = address("Sysvar1111111111111111111111111111111111111");
const CLOCK_SIZE = 40;
/** Where the Clock keeps `unix_timestamp`: after the slot, the epoch's start time, the epoch and the leader schedule's epoch. */
const UNIX_TIMESTAMP_OFFSET = 32;

/**
 * The chain's clock, in Unix seconds: the Clock sysvar's `unix_timestamp`,
 * read like any other account. It is the clock the program holds a passkey
 * approval's expiry to, so an approval's expiry counts from it, never from
 * the device's clock. Throws where the account isn't the Clock, which a
 * cluster always has: no approval is made without it.
 */
export async function readChainTime(
  reader: Pick<PullChainReader, "account">
): Promise<bigint> {
  const clock = await reader.account(CLOCK_SYSVAR);
  if (
    !clock ||
    clock.owner !== SYSVAR_PROGRAM ||
    clock.data.length !== CLOCK_SIZE
  )
    throw new Error("The chain's clock can't be read");
  return getI64Decoder().decode(clock.data, UNIX_TIMESTAMP_OFFSET);
}

/**
 * Whether `owner` can pull now, and what the pull is built from if so.
 *
 * - "no-token": the wallet has no token on Bench.
 * - "not-live": its token hasn't launched yet, so there is nothing to pull.
 *   `sale` is its trusted sale as the token's state has it (the owner's
 *   page shows it); null where the state says live but its launch record
 *   can't be read yet.
 * - "retired": its launch record is a retired token's, from the time Bench
 *   also launched on another AMM (app/lib/amm/venue.ts: RetiredTokenError).
 *   Nothing can be traded, claimed or pulled here any more. `pulls` is how
 *   often its owner pulled while it could be.
 * - "pool-opened": DLMM Pro opened the token's pool to everyone (holders
 *   bought every token in it); the program refuses every pull of it, for
 *   good.
 * - "pool-paused": Meteora's operators switched something off in the
 *   token's pool (its swaps, its adding of liquidity, or both), or a group
 *   of actions a pull needs on their switch over the whole of DLMM Pro
 *   (app/lib/dlmm/circuit-breaker.ts); DLMM Pro refuses a pull until it is
 *   switched on again, with or without a passkey. Fee claims go on, but
 *   where the switch has them off too (`claimsPaused`).
 * - "no-pull-keys": no passkey is registered for the wallet.
 */
export type PullReadiness =
  | { status: "ready"; input: PullInput; pulls: number }
  | { status: "no-token" }
  | { status: "not-live"; mint: Address; sale: OwnSale | null }
  | { status: "retired"; mint: Address; pulls: number }
  | {
      status: "pool-opened";
      mint: Address;
      pool: Address;
      pulls: number;
      dlmm: DlmmPoolAccounts;
    }
  | {
      status: "pool-paused";
      mint: Address;
      pool: Address;
      pulls: number;
      /** The pool's accounts, which the token's fee claims name. */
      dlmm: DlmmPoolAccounts;
      /** Only where it is so: Meteora's switch has fee claims off too. */
      claimsPaused?: true;
    }
  | {
      status: "no-pull-keys";
      mint: Address;
      pool: Address;
      pulls: number;
      /** The pool's accounts, which the token's fee claims name too (`PullInput.dlmm`). */
      dlmm: DlmmPoolAccounts;
    };

/** The owner's trusted sale as their token's state has it, before the launch. */
export type OwnSale = {
  /** The token's number, as its state names it. */
  number: number;
  /** As stored: a close that lapsed after 7 days is still stored as closed (app/lib/market/sale.ts: salePhaseOf). */
  phase: SalePhase;
  /** Unix time of the owner's close; 0 while the sale is open. */
  closedAt: bigint;
  /** Unix time a lapse reopened the sale, as stored; 0 if it never did (app/lib/market/sale.ts: closableFrom). */
  reopenedAt: bigint;
  /** Lamports committed: frozen once the sale is closed. */
  presaleTotal: bigint;
  /** Tickets holding a deposit. */
  depositors: number;
};

/** The account's data if it is the program's own, with this size and discriminator; else null. */
async function programAccount(
  reader: PullChainReader,
  address: Address,
  programId: Address,
  size: number,
  discriminator: ReadonlyUint8Array
): Promise<Uint8Array | null> {
  const account = await reader.account(address);
  if (
    !account ||
    account.owner !== programId ||
    account.data.length !== size ||
    !discriminator.every((byte, i) => account.data[i] === byte)
  )
    return null;
  return account.data;
}

/** The owner's pull keys as their account has them; null without an account or without a key. */
export async function readPullKeysState(
  reader: PullChainReader,
  programId: Address,
  owner: Address
): Promise<PullKeysState | null> {
  const [address] = await findPullKeysPda(
    { owner },
    { programAddress: programId }
  );
  const data = await programAccount(
    reader,
    address,
    programId,
    getPullKeysSize(),
    PULL_KEYS_DISCRIMINATOR
  );
  if (!data) return null;
  const account = getPullKeysDecoder().decode(data);
  if (account.owner !== owner || account.keyCount === 0) return null;
  return {
    keys: account.keys
      .slice(0, account.keyCount)
      .map((key) => new Uint8Array(key)),
    counter: account.counter,
    recoveryKey: new Uint8Array(account.recoveryKey),
    recoveryStartedAt: account.recoveryStartedAt,
  };
}

export async function loadPullInput(
  reader: PullChainReader,
  config: PullPageConfig,
  owner: Address
): Promise<PullReadiness> {
  const programId = config.programId;
  const [tokenStateAddress] = await findTokenStatePda(
    { owner },
    { programAddress: programId }
  );
  const tokenData = await programAccount(
    reader,
    tokenStateAddress,
    programId,
    getTokenStateSize(),
    TOKEN_STATE_DISCRIMINATOR
  );
  if (!tokenData) return { status: "no-token" };
  const token = getTokenStateDecoder().decode(tokenData);
  if (token.owner !== owner) return { status: "no-token" };
  const mint = token.mint;
  if (token.phase !== SalePhase.Live)
    return {
      status: "not-live",
      mint,
      // Written out field by field: nothing else of the state is kept.
      sale: {
        number: token.number,
        phase: token.phase,
        closedAt: token.closedAt,
        reopenedAt: token.reopenedAt,
        presaleTotal: token.presaleTotal,
        depositors: token.depositors,
      },
    };

  // The pool is the one in the launch record.
  const [recordAddress] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [LAUNCH_SEED, getAddressEncoder().encode(mint)],
  });
  const recordData = await programAccount(
    reader,
    recordAddress,
    programId,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  if (!recordData) return { status: "not-live", mint, sale: null };
  const record = getLaunchRecordDecoder().decode(recordData);
  if (record.mint !== mint) return { status: "not-live", mint, sale: null };
  const pool = record.pool;
  // A retired token's record (app/lib/amm/venue.ts): nothing is built for it.
  try {
    venueOf(record);
  } catch (error) {
    if (error instanceof RetiredTokenError)
      return { status: "retired", mint, pulls: record.pulls };
    throw error;
  }
  // The pull names the pool's accounts as the token's DLMM Pro record has
  // them. A record that isn't the one the launch record names is no pull.
  const dlmmData = await programAccount(
    reader,
    await findDlmmPoolRecordAddress(mint, programId),
    programId,
    getDlmmPoolSize(),
    DLMM_POOL_DISCRIMINATOR
  );
  const dlmmRecord = dlmmData ? getDlmmPoolDecoder().decode(dlmmData) : null;
  if (
    !dlmmRecord ||
    dlmmRecord.mint !== mint ||
    dlmmRecord.pool !== pool ||
    dlmmRecord.position !== record.position
  )
    return { status: "not-live", mint, sale: null };
  const dlmm = await dlmmPoolAccountsOf(dlmmRecord);

  // The chain's clock with the blockhash: an approval made from this read
  // counts its expiry from it. The owner's wallet, which pays the pull's fee
  // and tip and is paid the pull's SOL, with its program and data, and what
  // it must keep. The pool too, and Meteora's switch over the whole of DLMM
  // Pro.
  const [
    pullKeys,
    lifetime,
    chainTime,
    wallet,
    walletMinimum,
    dlmmPool,
    benchPayer,
    meteorasSwitch,
  ] = await Promise.all([
    readPullKeysState(reader, programId, owner),
    reader.latestBlockhash(),
    readChainTime(reader),
    reader.account(owner),
    reader.walletMinimum(),
    reader.account(pool),
    readGlobalBenchPayer(reader, programId),
    reader.account(DLMM_POOL_AUTHORITY_ADDRESS),
  ]);
  // A pool DLMM Pro opened can't be pulled, for good (app/lib/dlmm/pool.ts:
  // dlmmPoolOpened); one Meteora's operators paused, not until it is
  // switched on again (dlmmPoolPaused), nor while their switch over the
  // whole of DLMM Pro has a group a pull needs off. Either is said whatever
  // the passkey.
  const header = dlmmPool ? dlmmPoolHeader(dlmmPool) : null;
  if (header && dlmmPoolOpened(header))
    return { status: "pool-opened", mint, pool, pulls: record.pulls, dlmm };
  const switchedOff = dlmmSwitchedOff(meteorasSwitch);
  if (
    (header && dlmmPoolPaused(header)) ||
    isDlmmActionSwitchedOff(switchedOff, "pull")
  )
    return {
      status: "pool-paused",
      mint,
      pool,
      pulls: record.pulls,
      dlmm,
      ...(isDlmmActionSwitchedOff(switchedOff, "claim")
        ? { claimsPaused: true as const }
        : {}),
    };
  if (!pullKeys)
    return { status: "no-pull-keys", mint, pool, pulls: record.pulls, dlmm };
  return {
    status: "ready",
    input: {
      config,
      owner,
      mint,
      pool,
      pullKeys,
      lifetime,
      chainTime,
      walletLamports: wallet?.lamports ?? 0n,
      walletPlain: isPlainWallet(wallet),
      walletMinimum,
      benchPayer,
      dlmm,
    },
    pulls: record.pulls,
  };
}

/** The pool as DLMM Pro keeps it, if `account` is DLMM Pro's pool; else null. */
function dlmmPoolHeader(account: {
  owner: Address;
  data: Uint8Array;
}): DlmmPool | null {
  if (account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  try {
    return decodeDlmmPool(account.data);
  } catch {
    return null;
  }
}
