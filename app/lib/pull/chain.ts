/**
 * What a page reads from the chain so a pull is ready before the owner
 * decides (docs/creator-withdrawal-model.md, Pull without warning 3: the
 * browser builds the pull "from the pool data the token page already
 * loads"): the owner's token, its launch record with the pool, the owner's
 * pull keys with their counter, and a recent blockhash.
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
  createSolanaRpc,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
  type Blockhash,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  findPullKeysPda,
  findTokenStatePda,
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
import type { PullInput, PullKeysState, PullPageConfig } from "./client";

/** What the loader asks the browser's RPC; tests replace it. */
export type PullChainReader = {
  /** An account's owner and data at "confirmed"; null if nothing lives there. */
  account(
    address: Address
  ): Promise<{ owner: Address; data: Uint8Array } | null>;
  /** A recent blockhash at "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }>;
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
  };
}

/**
 * Whether `owner` can pull now, and what the pull is built from if so.
 *
 * - "no-token": the wallet has no token on Bench.
 * - "not-live": its token hasn't launched yet, so there is nothing to pull.
 *   `sale` is its trusted sale as the token's state has it (the owner's
 *   page shows it); null where the state says live but its launch record
 *   can't be read yet.
 * - "restart-pending": an earlier pull's restart is still owed (`reseed`);
 *   the program refuses another pull until then.
 * - "no-pull-keys": no passkey is registered for the wallet.
 */
export type PullReadiness =
  | { status: "ready"; input: PullInput; pulls: number }
  | { status: "no-token" }
  | { status: "not-live"; mint: Address; sale: OwnSale | null }
  | { status: "restart-pending"; mint: Address; pool: Address; pulls: number }
  | { status: "no-pull-keys"; mint: Address; pool: Address; pulls: number };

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

  // The pool is the one in the launch record: its address depends on the
  // DAMM v2 config the token was launched through.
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
  if (record.restartPending)
    return { status: "restart-pending", mint, pool, pulls: record.pulls };

  const [pullKeys, lifetime] = await Promise.all([
    readPullKeysState(reader, programId, owner),
    reader.latestBlockhash(),
  ]);
  if (!pullKeys)
    return { status: "no-pull-keys", mint, pool, pulls: record.pulls };
  return {
    status: "ready",
    input: { config, owner, mint, pool, pullKeys, lifetime },
    pulls: record.pulls,
  };
}
