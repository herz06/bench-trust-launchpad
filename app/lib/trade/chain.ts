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
 * it is open, and once more when the member presses the button. A token on
 * DLMM Pro needs the two tick arrays of its pool's range in that request
 * too: which two they are follows from the pool account, so the first read
 * of such a pool takes a request more (see `loadTradeState`).
 *
 * **Which token `TT n` is, which pool is its own, and whether the token
 * is the member's, is the chain's word, not a server's.** Bench's route
 * names a number's mint and pool. They are traded only if the account the
 * program keeps for that number names the mint, and the launch record it
 * wrote for the mint names the pool. A member is the token's owner if the
 * program's token state of their wallet is this token's. And the program
 * is the one this page was built with, never one a route names.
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
  findTokenNumberPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalSize,
  getLaunchRecordDecoder,
  getLaunchRecordSize,
  getTokenNumberDecoder,
  getTokenNumberSize,
  getTokenStateDecoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  LAUNCH_RECORD_DISCRIMINATOR,
  LAUNCH_SEED,
  TOKEN_NUMBER_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import {
  venueOf,
  type DammVenue,
  type DlmmVenue,
  type TokenVenue,
} from "../amm/venue";
import { decodeDammPool, type DammPool } from "../damm-pool";
import { decodeDlmmPool } from "../dlmm/accounts";
import { findDlmmRangeTickArrays } from "../dlmm/addresses";
import { inspectBenchPool, type DlmmBenchPool } from "../dlmm/pool";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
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

/** How long the browser's RPC gets for one read. */
export const TRADE_READ_TIMEOUT_MS = 15_000;

/**
 * The reader for the browser's RPC URL (the public one of the trade
 * config). Every read gets `readTimeoutMs` and is given up after it.
 */
export function createTradeChainReader(
  rpcUrl: string,
  readTimeoutMs: number = TRADE_READ_TIMEOUT_MS
): TradeChainReader {
  const rpc = createSolanaRpc(rpcUrl);
  const base64 = getBase64Encoder();
  /** Ends a read the node doesn't answer in time. */
  const inTime = () => ({
    abortSignal: AbortSignal.timeout(readTimeoutMs),
  });
  return {
    async accounts(addresses) {
      if (addresses.length === 0) return [];
      const { value } = await rpc
        .getMultipleAccounts([...addresses], {
          encoding: "base64",
          commitment: "confirmed",
        })
        .send(inTime());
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
        .send(inTime());
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    async minimumBalance(space) {
      return BigInt(
        await rpc
          .getMinimumBalanceForRentExemption(BigInt(space))
          .send(inTime())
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
 * Where Bench's program recorded the token in `account`, its launch record
 * (`["launch", mint]`), trades: its pool and the AMM the pool is on
 * (app/lib/amm/venue.ts). Null if the account isn't the program's launch
 * record of that mint, or names an AMM this app has no code for.
 */
function recordedVenue(
  account: TradeChainAccount | null,
  programId: Address,
  mint: Address
): TokenVenue | null {
  const data = programAccount(
    account,
    programId,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  if (!data) return null;
  try {
    const record = getLaunchRecordDecoder().decode(data);
    return record.mint === mint ? venueOf(record) : null;
  } catch {
    return null;
  }
}

/**
 * The mint that the program keeps under a token number, from `account`
 * (`["token_number", n]`); null if the account isn't the program's record
 * of a number.
 */
function numberedMint(
  account: TradeChainAccount | null,
  programId: Address
): Address | null {
  const data = programAccount(
    account,
    programId,
    getTokenNumberSize(),
    TOKEN_NUMBER_DISCRIMINATOR
  );
  if (!data) return null;
  try {
    return getTokenNumberDecoder().decode(data).mint;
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

/** The member's side of a trade's state. */
type TradeMember = {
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
};

/**
 * What a trade is worked out from: one moment of the chain. Where the
 * token trades and its pool go together: a pool of the AMM the token's
 * launch record names, as that AMM's own reader gives it.
 */
export type TradeState = (
  | {
      /** Where the token trades, as its launch record says: on DAMM v2, in this pool. */
      venue: DammVenue;
      /** The token's pool. */
      pool: DammPool;
    }
  | {
      /** Where the token trades, as its launch record says: on DLMM Pro, in this pool. */
      venue: DlmmVenue;
      /** The token's pool, read as a Bench pool with the two tick arrays of its range (app/lib/dlmm/pool.ts). */
      pool: DlmmBenchPool;
    }
) & {
  /** The member's wallet, tokens and accounts; null when nobody is signed in. */
  member: TradeMember | null;
  /**
   * The referral account to name in a trade: the treasury's wrapped-SOL
   * account, if there is a treasury and the account is there and is what a
   * swap can pay into. Null otherwise: the trade then names none.
   */
  referralAccount: Address | null;
};

/**
 * The two tick arrays of each DLMM Pro pool read so far, the floor's and
 * the top's, by the pool's address. They follow from the pool account's
 * own header, which never changes (app/lib/dlmm/addresses.ts:
 * findDlmmRangeTickArrays), so they are worked out once per pool and kept
 * for as long as the page is open.
 */
const rangeTickArrays = new Map<Address, readonly [Address, Address]>();

/**
 * The two tick arrays of the range of the DLMM Pro pool at `pool`, from its
 * account as read; null if that isn't a pool of DLMM Pro's.
 */
async function rangeTickArraysOf(
  account: TradeChainAccount | null,
  pool: Address
): Promise<readonly [Address, Address] | null> {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  let header: { initSqrtPrice: bigint; tickSpacing: number };
  try {
    header = decodeDlmmPool(account.data);
  } catch {
    return null;
  }
  return findDlmmRangeTickArrays(pool, header);
}

/** The token's DAMM v2 pool in `account`: DAMM v2's pool account, pairing `mint` with wrapped SOL; else null. */
function dammPoolOf(
  account: TradeChainAccount | null,
  mint: Address
): DammPool | null {
  if (!account || account.owner !== DAMM_V2_PROGRAM_ADDRESS) return null;
  let pool: DammPool;
  try {
    pool = decodeDammPool(account.data);
  } catch {
    return null;
  }
  return pool.tokenAMint === mint && pool.tokenBMint === WSOL_MINT_ADDRESS
    ? pool
    : null;
}

/**
 * The pool, the member's wallet and accounts, and the referral account, in
 * one request. Null if this isn't `TT number` and its pool as a trade
 * needs them: `mint` the one the program keeps under that number, `pool`
 * the one it recorded at the launch of `mint`, on the AMM it recorded, and
 * a pool of that AMM's as a quote needs it:
 * - on DAMM v2, a pool account pairing `mint` with wrapped SOL;
 * - on DLMM Pro, a pool that reads as a Bench pool, with the two tick
 *   arrays of its range (app/lib/dlmm/pool.ts: inspectBenchPool). Any
 *   other (one a pull emptied, say, or one others joined after it opened)
 *   isn't traded here.
 *
 * `member` names the wallet and its two token accounts for the mint
 * (instructions.ts: findTraderAccounts); null for a visitor, for whom only
 * the pool and its records are read.
 *
 * The request is `[pool, the number's record, the launch record, the
 * wallet, its two token accounts, its token state, the referral account]`,
 * the member's four and the referral account only where they are asked
 * for. For a DLMM Pro pool the two tick arrays of its range come right
 * after the launch record. Which two they are, the page learns from the
 * pool account itself: the first read of a DLMM Pro pool is the request
 * without them, then at once the request with them, from which the state
 * is taken. Every later read of that pool is one request, with them.
 */
export async function loadTradeState(
  reader: TradeChainReader,
  input: {
    /** Bench's program: its accounts say which token a number is and which pool is the token's. */
    programId: Address;
    /** The token's number: the n in "TT n". */
    number: number;
    mint: Address;
    pool: Address;
    member: { wallet: Address; tokens: Address; wsol: Address } | null;
    /** The treasury in Bench's settings (loadTreasury); null if there is none. */
    treasury: Address | null;
  }
): Promise<TradeState | null> {
  const { programId, mint, member, treasury } = input;
  // A number that can't be a token's is no token's.
  if (
    !Number.isInteger(input.number) ||
    input.number < 0 ||
    input.number > 0xffff_ffff
  )
    return null;
  const [[numberRecord], [launchRecord], referral, ownState] =
    await Promise.all([
      findTokenNumberPda(
        { number: input.number },
        { programAddress: programId }
      ),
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
  // A pool read before as DLMM Pro's: the two tick arrays of its range.
  const tickArrays = rangeTickArrays.get(input.pool) ?? [];
  const addresses = [
    input.pool,
    numberRecord,
    launchRecord,
    ...tickArrays,
    ...(member && ownState
      ? [member.wallet, member.tokens, member.wsol, ownState]
      : []),
    ...(referral ? [referral] : []),
  ];
  const accounts = await reader.accounts(addresses);
  if (accounts.length !== addresses.length)
    throw new Error("The accounts read don't match the ones asked for");

  const [poolAccount, numberAccount, recordAccount] = accounts;
  if (numberedMint(numberAccount, programId) !== mint) return null;
  const venue = recordedVenue(recordAccount, programId, mint);
  if (!venue || venue.pool !== input.pool) return null;
  let traded:
    | { venue: DammVenue; pool: DammPool }
    | { venue: DlmmVenue; pool: DlmmBenchPool };
  if (venue.amm === "damm") {
    const pool = dammPoolOf(poolAccount, mint);
    if (!pool) return null;
    traded = { venue, pool };
  } else {
    if (tickArrays.length === 0) {
      // The first read of this pool: its account says which two tick
      // arrays hold its range. They are kept, and the state is read again,
      // whole, with them: that read is the moment it is taken from.
      const found = await rangeTickArraysOf(poolAccount, input.pool);
      if (!found) return null;
      rangeTickArrays.set(input.pool, found);
      return loadTradeState(reader, input);
    }
    const read = inspectBenchPool({
      address: input.pool,
      mint,
      pool: poolAccount,
      floorTickArray: accounts[3],
      topTickArray: accounts[4],
    });
    if (!read.pool) return null;
    traded = { venue, pool: read.pool };
  }

  const referralAccount = referral ? accounts[accounts.length - 1] : null;
  const state: TradeState = {
    ...traded,
    member: null,
    referralAccount:
      referral && treasury && isReferralAccount(referralAccount, treasury)
        ? referral
        : null,
  };
  if (member) {
    const [wallet, tokens, wsol, tokenState] = accounts.slice(
      3 + tickArrays.length
    );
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
