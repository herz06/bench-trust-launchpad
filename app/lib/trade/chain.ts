/**
 * What the trade box reads from the chain, through the browser's RPC and
 * never through Bench (docs/docs-index.md, step 9: a trade is built, signed
 * and sent in the member's own browser, and a member's own figures are read
 * by their own browser):
 *
 *   loadTreasury(reader, programId)  → the treasury in Bench's settings
 *   loadTradeState(reader, …)        → the pool, the wallet, the member's
 *                                      accounts and the referral account
 *
 * The state is one request, so the pool a quote is worked out from, the SOL
 * and the tokens the member has, and the referral account are one moment of
 * the chain. The box loads it when it opens, again every few seconds while
 * it is open, and once more when the member presses the button.
 *
 * **Which pool is the token's, and whether the token is the member's own,
 * is the chain's word, not a server's.** Bench's route names the token's
 * mint and pool; the pool is traded on only if the launch record that
 * Bench's program wrote for that mint names it too. And a member is the
 * token's owner if the program's token state of their wallet is this
 * token's.
 *
 * The reader is a parameter, so tests pass their own. No server-only code.
 */
import {
  createSolanaRpc,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  getU64Decoder,
  type Address,
  type Blockhash,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  findGlobalPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalSize,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  getTokenStateDecoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  LAUNCH_RECORD_DISCRIMINATOR,
  LAUNCH_SEED,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import { decodeDammPool, type DammPool } from "../damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { findReferralAccount, isReferralAccount } from "./referral";

/** An account as the chain has it. */
export type TradeChainAccount = {
  owner: Address;
  lamports: bigint;
  data: Uint8Array;
};

/** What the trade box asks the browser's RPC; tests replace it. */
export type TradeChainReader = {
  /**
   * Several accounts as they were at one moment, at "confirmed": one
   * request, so none is from a later slot than another. In `addresses`'
   * order, null where nothing lives.
   */
  accounts(
    addresses: readonly Address[]
  ): Promise<(TradeChainAccount | null)[]>;
  /** A recent blockhash at "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }>;
  /** The rent-exempt minimum for `space` bytes, on this cluster. */
  minimumBalance(space: number): Promise<bigint>;
};

/** The reader for the browser's RPC URL (the public one of the trade config). */
export function createTradeChainReader(rpcUrl: string): TradeChainReader {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  return {
    async accounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await rpc
        .getMultipleAccounts([...addresses], {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send();
      if (value.length !== addresses.length)
        throw new Error("The accounts read don't match the ones asked for");
      return value.map((account) =>
        account
          ? {
              owner: account.owner,
              lamports: BigInt(account.lamports),
              data: new Uint8Array(base64.encode(account.data[0])),
            }
          : null
      );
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
    async minimumBalance(space) {
      return BigInt(
        await rpc.getMinimumBalanceForRentExemption(BigInt(space)).send()
      );
    },
  };
}

/**
 * `account`'s data if it is the program's own account of one kind: owned
 * by the program, of that kind's size, with its discriminator. Else null.
 */
function programAccount(
  account: TradeChainAccount | null,
  programId: Address,
  size: number,
  discriminator: ReadonlyUint8Array
): Uint8Array | null {
  if (
    !account ||
    account.owner !== programId ||
    account.data.length !== size ||
    !discriminator.every((byte, i) => account.data[i] === byte)
  )
    return null;
  return account.data;
}

/** A System Program account that was never set: how the settings write "no treasury". */
const UNSET_ADDRESS = "11111111111111111111111111111111" as Address;

/**
 * The treasury in Bench's settings on the chain, to which the referral
 * share of a trade goes (referral.ts); null if the admin has set none, or
 * the settings account isn't there or isn't the program's. Without a
 * treasury a trade names no referral account, and fills all the same.
 */
export async function loadTreasury(
  reader: TradeChainReader,
  programId: Address
): Promise<Address | null> {
  const [address] = await findGlobalPda({ programAddress: programId });
  const [account] = await reader.accounts([address]);
  const data = programAccount(
    account,
    programId,
    getGlobalSize(),
    GLOBAL_DISCRIMINATOR
  );
  if (!data) return null;
  const { treasury } = getGlobalDecoder().decode(data);
  return treasury === UNSET_ADDRESS ? null : treasury;
}

/**
 * The pool that Bench's program recorded for the token in `account`, its
 * launch record (`["launch", mint]`); null if the account isn't the
 * program's launch record of that mint.
 */
function recordedPool(
  account: TradeChainAccount | null,
  programId: Address,
  mint: Address
): Address | null {
  const data = programAccount(
    account,
    programId,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  if (!data) return null;
  try {
    const record = getLaunchRecordDecoder().decode(data);
    return record.mint === mint ? record.pool : null;
  } catch {
    return null;
  }
}

/**
 * The mint of the token `wallet` owns, from `account`, the program's token
 * state of that wallet (`["token_state", owner]`); null if the wallet has
 * no token.
 */
function ownedMint(
  account: TradeChainAccount | null,
  programId: Address,
  wallet: Address
): Address | null {
  const data = programAccount(
    account,
    programId,
    getTokenStateSize(),
    TOKEN_STATE_DISCRIMINATOR
  );
  if (!data) return null;
  try {
    const state = getTokenStateDecoder().decode(data);
    return state.owner === wallet ? state.mint : null;
  } catch {
    return null;
  }
}

/** An SPL token account: its size, and where its mint, its owner, its amount and its state sit. */
const TOKEN_ACCOUNT_SIZE = 165;
const TOKEN_ACCOUNT_OWNER_OFFSET = 32;
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;
const TOKEN_ACCOUNT_STATE_OFFSET = 108;
const TOKEN_ACCOUNT_INITIALIZED = 1;

/**
 * What a token account of `wallet` for `mint` holds, or null if `account`
 * isn't one: the Token program's, of a token account's size, for that mint,
 * owned by that wallet, and usable (initialized, not frozen).
 */
function tokenAmount(
  account: TradeChainAccount | null,
  mint: Address,
  wallet: Address
): bigint | null {
  if (
    !account ||
    account.owner !== TOKEN_PROGRAM_ADDRESS ||
    account.data.length !== TOKEN_ACCOUNT_SIZE
  )
    return null;
  const key = getAddressDecoder();
  if (
    key.decode(account.data, 0) !== mint ||
    key.decode(account.data, TOKEN_ACCOUNT_OWNER_OFFSET) !== wallet ||
    account.data[TOKEN_ACCOUNT_STATE_OFFSET] !== TOKEN_ACCOUNT_INITIALIZED
  )
    return null;
  return getU64Decoder().decode(account.data, TOKEN_ACCOUNT_AMOUNT_OFFSET);
}

/** What a trade is worked out from: one moment of the chain. */
export type TradeState = {
  /** The token's pool. */
  pool: DammPool;
  /** The member's wallet, tokens and accounts; null when nobody is signed in. */
  member: {
    /** The SOL in the wallet, in lamports. */
    walletLamports: bigint;
    /** The member's tokens, in base units: 0 without a token account. */
    holding: bigint;
    /** Whether the member's token account for the mint exists. */
    hasTokenAccount: boolean;
    /** Whether the member's wrapped-SOL account exists (a trade creates and closes it). */
    hasWsolAccount: boolean;
    /**
     * The token is the member's own: the program's token state of their
     * wallet is this token's. An owner doesn't trade their token
     * (refusal.ts).
     */
    ownsToken: boolean;
  } | null;
  /**
   * The referral account to name in a trade: the treasury's wrapped-SOL
   * account, if there is a treasury and the account is there and is what a
   * swap can pay into. Null otherwise: the trade then names none.
   */
  referralAccount: Address | null;
};

/**
 * The pool, the member's wallet and accounts, and the referral account, in
 * one request. Null if `pool` isn't the token's pool as a trade needs it:
 * the pool that Bench's program recorded at the launch of `mint`, DAMM
 * v2's, a pool account, pairing `mint` with wrapped SOL.
 *
 * `member` names the wallet and its two token accounts for the mint
 * (instructions.ts: findTraderAccounts); null for a visitor, for whom only
 * the pool and its record are read.
 */
export async function loadTradeState(
  reader: TradeChainReader,
  input: {
    /** Bench's program: its launch record says which pool is the token's. */
    programId: Address;
    mint: Address;
    pool: Address;
    member: { wallet: Address; tokens: Address; wsol: Address } | null;
    /** The treasury in Bench's settings (loadTreasury); null if there is none. */
    treasury: Address | null;
  }
): Promise<TradeState | null> {
  const { programId, mint, member, treasury } = input;
  const [[launchRecord], referral, ownState] = await Promise.all([
    getProgramDerivedAddress({
      programAddress: programId,
      seeds: [LAUNCH_SEED, getAddressEncoder().encode(mint)],
    }),
    treasury ? findReferralAccount(treasury) : null,
    member
      ? findTokenStatePda(
          { owner: member.wallet },
          { programAddress: programId }
        ).then(([found]) => found)
      : null,
  ]);
  const addresses = [
    input.pool,
    launchRecord,
    ...(member && ownState
      ? [member.wallet, member.tokens, member.wsol, ownState]
      : []),
    ...(referral ? [referral] : []),
  ];
  const accounts = await reader.accounts(addresses);
  if (accounts.length !== addresses.length)
    throw new Error("The accounts read don't match the ones asked for");

  const [poolAccount, recordAccount] = accounts;
  if (recordedPool(recordAccount, programId, mint) !== input.pool) return null;
  if (!poolAccount || poolAccount.owner !== DAMM_V2_PROGRAM_ADDRESS)
    return null;
  let pool: DammPool;
  try {
    pool = decodeDammPool(poolAccount.data);
  } catch {
    return null;
  }
  if (pool.tokenAMint !== mint || pool.tokenBMint !== WSOL_MINT_ADDRESS)
    return null;

  const referralAccount = referral ? accounts[accounts.length - 1] : null;
  const state: TradeState = {
    pool,
    member: null,
    referralAccount:
      referral && treasury && isReferralAccount(referralAccount, treasury)
        ? referral
        : null,
  };
  if (member) {
    const [, , wallet, tokens, wsol, tokenState] = accounts;
    const holding = tokenAmount(tokens, mint, member.wallet);
    state.member = {
      walletLamports: wallet?.lamports ?? 0n,
      holding: holding ?? 0n,
      hasTokenAccount: holding !== null,
      hasWsolAccount:
        tokenAmount(wsol, WSOL_MINT_ADDRESS, member.wallet) !== null,
      ownsToken: ownedMint(tokenState, programId, member.wallet) === mint,
    };
  }
  return state;
}
