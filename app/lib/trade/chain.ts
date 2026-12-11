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
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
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
import { venueOf, type DlmmVenue, type TokenVenue } from "../amm/venue";
import { isPlainWallet } from "../chain/plain-wallet";
import {
  decodeTokenAccount,
  standingOf,
  TOKEN_ACCOUNT_INITIALIZED,
  type AccountStanding,
} from "../chain/token-account";
import { decodeDlmmPool } from "../dlmm/accounts";
import { findDlmmRangeTickArrays } from "../dlmm/addresses";
import {
  dlmmSwitchedOff,
  isDlmmActionSwitchedOff,
} from "../dlmm/circuit-breaker";
import { inspectBenchPool, type DlmmBenchPool } from "../dlmm/pool";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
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
  /**
   * Every token account of `mint` that `wallet` holds, as the Token
   * program keeps them (the RPC's index of holders), at "confirmed": where
   * the member's usual accounts of a token are spoiled, their others are
   * found this way (the verification round's R-H-04-V1), to sell from and
   * to show, never to pay a buy into: the listing is the RPC's word alone
   * (the follow-up round's 05-3). Without it (some tests), none is looked
   * for.
   */
  tokenAccountsOf?(
    wallet: Address,
    mint: Address
  ): Promise<{ address: Address; data: Uint8Array }[]>;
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
    async tokenAccountsOf(wallet, mint) {
      const { value } = await rpc
        .getTokenAccountsByOwner(
          wallet,
          { mint },
          { encoding: "base64", commitment: "confirmed" }
        )
        .send(inTime());
      return value
        .filter(({ account }) => account.owner === TOKEN_PROGRAM_ADDRESS)
        .map(({ pubkey, account }) => ({
          address: pubkey,
          data: new Uint8Array(base64.encode(account.data[0])),
        }));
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
 * (`["launch", mint]`), trades: its pool on DLMM Pro (app/lib/amm/venue.ts).
 * Null if the account isn't the program's launch record of that mint, or is
 * a retired token's: nothing is built for one.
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

/**
 * What a token account of `wallet` for `mint` holds, or null if `account`
 * isn't one: the Token program's, a token account (app/lib/chain/
 * token-account.ts), for that mint, owned by that wallet, and usable
 * (initialized, not frozen).
 */
function tokenAmount(
  account: TradeChainAccount | null,
  mint: Address,
  wallet: Address
): bigint | null {
  if (!account || account.owner !== TOKEN_PROGRAM_ADDRESS) return null;
  const read = decodeTokenAccount(account.data);
  if (
    !read ||
    read.mint !== mint ||
    read.owner !== wallet ||
    read.state !== TOKEN_ACCOUNT_INITIALIZED
  )
    return null;
  return read.amount;
}

/**
 * What holds the member's receive address for a mint (instructions.ts:
 * findReceiveAccount): nothing but lamports someone sent (`empty`: an
 * account can be opened there), a clean account of the mint the member's
 * wallet holds (`clean`), one of theirs with a delegate or a close
 * authority (`spoiled`), or anything else (`taken`: a copied session can
 * put an account there that nobody can ever remove).
 */
function receiveSlotOf(
  account: TradeChainAccount | null,
  mint: Address,
  wallet: Address
): "empty" | "clean" | "spoiled" | "taken" {
  if (
    !account ||
    (account.owner === SYSTEM_ADDRESS && account.data.length === 0)
  )
    return "empty";
  if (account.owner !== TOKEN_PROGRAM_ADDRESS) return "taken";
  const read = decodeTokenAccount(account.data);
  if (
    !read ||
    read.mint !== mint ||
    read.owner !== wallet ||
    read.state !== TOKEN_ACCOUNT_INITIALIZED
  )
    return "taken";
  return read.delegate === null && read.closeAuthority === null
    ? "clean"
    : "spoiled";
}

/** The System Program: what owns an address nothing was opened at. */
const SYSTEM_ADDRESS = "11111111111111111111111111111111" as Address;

/**
 * The member's own usable accounts of `mint` among `found` (the RPC's
 * listing), besides those in `besides`: initialized, of the mint, held by
 * the wallet; with what each holds and what stands on it.
 */
function ownAccountsOf(
  found: readonly { address: Address; data: Uint8Array }[],
  mint: Address,
  wallet: Address,
  besides: readonly Address[]
) {
  return found.flatMap(({ address, data }) => {
    if (besides.includes(address)) return [];
    const read = decodeTokenAccount(data);
    if (
      !read ||
      read.mint !== mint ||
      read.owner !== wallet ||
      read.state !== TOKEN_ACCOUNT_INITIALIZED
    )
      return [];
    return [
      {
        address,
        amount: read.amount,
        delegate: read.delegate,
        closeAuthority: read.closeAuthority,
      },
    ];
  });
}

/** The member's side of a trade's state. */
export type TradeMember = {
  /** The SOL in the wallet, in lamports. */
  walletLamports: bigint;
  /**
   * The wallet is a plain wallet, as Bench's program decides it
   * (app/lib/chain/plain-wallet.ts): the System Program's, without data.
   * One that isn't (a copied session made it a nonce account, say: the
   * second review's H-23) doesn't trade on Bench: what a sale pays into it
   * could be taken by someone else (refusal.ts).
   */
  walletPlain: boolean;
  /** The member's tokens in the account a sale sells from (`sellFrom`), in base units: 0 without one. */
  holding: bigint;
  /** Whether the member's associated token account for the mint exists: a buy pays into it, or opens it. */
  hasTokenAccount: boolean;
  /**
   * The account a sale sells from: the member's associated token account,
   * or where that holds none of the token (it isn't there, another wallet
   * holds it, or it is empty) their other account of it, where that holds
   * some (instructions.ts: findReceiveAccount; a trusted sale's tokens that
   * waited are paid there when the associated account can't take them).
   */
  sellFrom: Address;
  /**
   * A sale of everything may close `sellFrom`: nobody else holds its close
   * authority, who alone could close it then (client.ts).
   */
  sellFromClosable: boolean;
  /**
   * Where a buy's tokens go while another wallet holds the member's
   * associated account (the verification round's R-H-04-V1): only to an
   * address the wallet alone can have opened an account at, never to one
   * the browser's RPC listed, which could name anyone's account with data
   * that claims the member (the follow-up round's 05-3).
   * - `receive`: the member's receive address (instructions.ts:
   *   findReceiveAccount, worked out from the wallet and the mint), where it
   *   is theirs and clean, or empty (`opens`: the buy opens it);
   * - `new`: else a new account the buy opens, at a seed drawn when the
   *   trade is made (client.ts).
   * Null (or absent) while the associated account takes the buy.
   */
  buyInto?: { at: "receive"; opens: boolean } | { at: "new" } | null;
  /**
   * What stands on the member's associated token account for the mint,
   * where a buy's tokens go and a sale's come from: a delegate, a close
   * authority, or that it was handed to another wallet (the second
   * review's H-04). A buy isn't paid into an account with a delegate or
   * one handed away (refusal.ts), a sale of everything doesn't close one
   * with a close authority (client.ts), and the box warns of each.
   */
  tokenAccount: AccountStanding;
  /**
   * What stands on the member's associated wrapped-SOL account. Trades
   * don't use it any more (each has its own: instructions.ts), so a close
   * authority on it changes nothing; a delegate is revoked with the
   * token's (revoke.ts).
   */
  wsolAccount: AccountStanding;
  /**
   * The member's accounts of the two above with a delegate, the token's
   * first: what Revoke takes back (revoke.ts).
   */
  delegated: readonly Address[];
  /**
   * The token is the member's own: the program's token state of their
   * wallet is this token's. An owner doesn't trade their token
   * (refusal.ts).
   */
  ownsToken: boolean;
};

/**
 * What a trade is worked out from: one moment of the chain. Where the
 * token trades and its pool go together: the pool the token's launch record
 * names, as DLMM Pro's reader gives it.
 */
export type TradeState = {
  /** Where the token trades, as its launch record says: on DLMM Pro, in this pool. */
  venue: DlmmVenue;
  /** The token's pool, read as a Bench pool with the two tick arrays of its range (app/lib/dlmm/pool.ts). */
  pool: DlmmBenchPool;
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

/**
 * The pool, the member's wallet and accounts, and the referral account, in
 * one request. Null if this isn't `TT number` and its pool as a trade
 * needs them: `mint` the one the program keeps under that number, `pool`
 * the one it recorded at the launch of `mint`, on DLMM Pro, and a pool that
 * reads as a Bench pool, with the two tick arrays of its range
 * (app/lib/dlmm/pool.ts: inspectBenchPool). Any other (a retired token's,
 * one a pull emptied, say, or one others joined after it opened) isn't
 * traded here. Nor is any while Meteora's switch over the whole of DLMM
 * Pro has its swaps off (app/lib/dlmm/circuit-breaker.ts), when DLMM Pro
 * refuses every trade.
 *
 * `member` names the wallet and its two token accounts for the mint
 * (instructions.ts: findTraderAccounts), and where it is given the other
 * account of the mint a sale can sell from (`other`: findReceiveAccount);
 * null for a visitor, for whom only the pool and its records are read.
 *
 * The request is `[pool, the number's record, the launch record, the
 * wallet, its two token accounts, its token state, its other account, the
 * referral account, DLMM Pro's pool authority]`, the member's and the
 * referral account only where they are asked for; Meteora's switch lies at
 * the pool authority. The two tick arrays of the pool's range come right
 * after the launch record. Which two they are, the page learns from the pool account itself:
 * the first read of a pool is the request without them, then at once the
 * request with them, from which the state is taken. Every later read of
 * that pool is one request, with them.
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
    member: {
      wallet: Address;
      tokens: Address;
      wsol: Address;
      /** The member's other account of the mint (instructions.ts: findReceiveAccount). */
      other?: Address;
    } | null;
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
  // A pool read before: the two tick arrays of its range.
  const tickArrays = rangeTickArrays.get(input.pool) ?? [];
  const addresses = [
    input.pool,
    numberRecord,
    launchRecord,
    ...tickArrays,
    ...(member && ownState
      ? [
          member.wallet,
          member.tokens,
          member.wsol,
          ownState,
          ...(member.other ? [member.other] : []),
        ]
      : []),
    ...(referral ? [referral] : []),
    DLMM_POOL_AUTHORITY_ADDRESS,
  ];
  const accounts = await reader.accounts(addresses);
  if (accounts.length !== addresses.length)
    throw new Error("The accounts read don't match the ones asked for");

  const [poolAccount, numberAccount, recordAccount] = accounts;
  if (numberedMint(numberAccount, programId) !== mint) return null;
  const venue = recordedVenue(recordAccount, programId, mint);
  if (!venue || venue.pool !== input.pool) return null;
  if (tickArrays.length === 0) {
    // The first read of this pool: its account says which two tick arrays
    // hold its range. They are kept, and the state is read again, whole,
    // with them: that read is the moment it is taken from.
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
  const switchAccount = accounts[accounts.length - 1];
  if (isDlmmActionSwitchedOff(dlmmSwitchedOff(switchAccount), "trade"))
    return null;

  const referralAccount = referral ? accounts[accounts.length - 2] : null;
  const state: TradeState = {
    venue,
    pool: read.pool,
    member: null,
    referralAccount:
      referral && treasury && isReferralAccount(referralAccount, treasury)
        ? referral
        : null,
  };
  if (member) {
    const [wallet, tokens, wsol, tokenState, otherAccount] = accounts.slice(
      3 + tickArrays.length
    );
    const holding = tokenAmount(tokens, mint, member.wallet);
    // A sale sells from the associated account while that holds some of
    // the token; where it holds none (it isn't there, another wallet holds
    // it, or it is empty), from the member's other account, if that holds
    // some: where a trusted sale's tokens that waited were paid
    // (revoke.ts: receiveTokens).
    const other = member.other
      ? tokenAmount(otherAccount ?? null, mint, member.wallet)
      : null;
    const fromOther =
      member.other !== undefined && (holding ?? 0n) === 0n && (other ?? 0n) > 0n
        ? member.other
        : null;
    const standing = (account: TradeChainAccount | null, of: Address) =>
      standingOf(account, {
        mint: of,
        wallet: member.wallet,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
    const tokenAccount = standing(tokens, mint);
    const wsolAccount = standing(wsol, WSOL_MINT_ADDRESS);
    // Where the usual two are spoiled (another wallet holds the associated
    // one, or something else holds the receive address), the member's other
    // accounts of the mint are looked for (R-H-04-V1): one a Receive or a
    // buy opened at a new address since, for a sale to sell from. A sale
    // the wallet signs can't move tokens out of an account it doesn't hold,
    // so a listing that lies costs it nothing.
    const receive = member.other
      ? receiveSlotOf(otherAccount ?? null, mint, member.wallet)
      : "empty";
    const listed =
      (tokenAccount.handedAway || receive === "taken") && reader.tokenAccountsOf
        ? ownAccountsOf(
            await reader.tokenAccountsOf(member.wallet, mint),
            mint,
            member.wallet,
            [member.tokens, ...(member.other ? [member.other] : [])]
          )
        : [];
    const richest = listed.reduce<(typeof listed)[number] | null>(
      (best, one) => (!best || one.amount > best.amount ? one : best),
      null
    );
    const fromListed =
      fromOther === null &&
      (holding ?? 0n) === 0n &&
      richest &&
      richest.amount > 0n
        ? richest
        : null;
    const sold = fromListed
      ? { closeAuthority: fromListed.closeAuthority }
      : fromOther
        ? standing(otherAccount ?? null, mint)
        : tokenAccount;
    // A buy after a hand-over: the receive address where it is the member's
    // and clean, or empty; else a new one. Never one the listing named
    // (05-3): the listing is only where a sale may sell from.
    const buyInto: TradeMember["buyInto"] = !tokenAccount.handedAway
      ? null
      : member.other && receive === "clean"
        ? { at: "receive", opens: false }
        : member.other && receive === "empty"
          ? { at: "receive", opens: true }
          : { at: "new" };
    state.member = {
      walletLamports: wallet?.lamports ?? 0n,
      walletPlain: isPlainWallet(wallet),
      holding: fromListed
        ? fromListed.amount
        : ((fromOther ? other : holding) ?? 0n),
      // Whether the account a buy pays into is there already.
      hasTokenAccount: buyInto
        ? buyInto.at === "receive" && !buyInto.opens
        : holding !== null,
      sellFrom: fromListed?.address ?? fromOther ?? member.tokens,
      sellFromClosable: sold.closeAuthority === null,
      buyInto,
      tokenAccount,
      wsolAccount,
      delegated: [
        ...(tokenAccount.delegate ? [member.tokens] : []),
        ...(wsolAccount.delegate ? [member.wsol] : []),
      ],
      ownsToken: ownedMint(tokenState, programId, member.wallet) === mint,
    };
  }
  return state;
}
