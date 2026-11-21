/**
 * The instructions of one trade on a Bench token's pool, as the member's own
 * browser builds them (docs/creator-withdrawal-model.md, Fees and Who pays
 * transaction fees and rent): the member's wallet pays the network fee, signs
 * alone and trades between its own accounts. No Bench server is in a trade's
 * path, and no Bench program either: a trade is one `swap2` of Meteora's
 * DAMM v2 between the member's two token accounts, with what wrapped SOL
 * needs around it. What is around the swap (`wrapTradeSwap`) and the checks
 * of its amounts (`assertTradeAmounts`) are the same for a token on DLMM
 * Pro, whose swap app/lib/amm/trade-instructions.ts puts in the middle.
 *
 * - A buy: the member's token account and their wrapped-SOL account are
 *   created if they are missing, the SOL to spend is wrapped, the swap runs,
 *   and the wrapped-SOL account is closed again.
 * - A sale: the wrapped-SOL account is created if it is missing, the swap
 *   runs, and the account is closed, which puts the SOL received into the
 *   wallet. A sale of everything the member holds closes their token account
 *   too.
 * - A large trade, on a cluster that sends those privately through Jito
 *   (protection.ts), ends with its tip: a transfer from the wallet to one of
 *   Jito's tip accounts, naming the generic marker (jito/tip.ts).
 *
 * Every trade is "exact in": the whole amount for at least `minimumOut`, or
 * nothing at all. The minimum comes from the quote the member saw (quote.ts,
 * `minimumOut`). The program fills a trade that brings nothing, so a trade
 * without a minimum isn't built here.
 *
 * The swap is built by hand from DAMM v2's IDL (anchor/idls/cp_amm.json): no
 * Meteora SDK, which needs web3.js v1. The scripts and the end-to-end tests
 * build their trades from the same parts (scripts/lib/damm-trades.ts).
 * tests/e2e/trade.e2e.test.ts holds trades built here against the real
 * program: they fill exactly as quote.ts quotes them.
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import {
  findAssociatedTokenPda,
  getCloseAccountInstruction,
  getCreateAssociatedTokenIdempotentInstruction,
  getSyncNativeInstruction,
} from "@solana-program/token";
import {
  AccountRole,
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  getU8Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
  type TransactionSigner,
} from "@solana/kit";
import {
  getTipInstruction,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../jito/tip";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import type { TradeProtection } from "./protection";

const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");
/** The System Program's instruction 2: Transfer { lamports }. */
const TRANSFER_INSTRUCTION = 2;
/** Anchor's discriminator of DAMM v2's `swap2` (anchor/idls/cp_amm.json). */
const SWAP2_DISCRIMINATOR = [65, 75, 63, 76, 235, 91, 91, 136];

/**
 * `swap2`'s modes: the whole amount or nothing, or as much of it as the
 * pool's price range takes. A trade made on Bench is always the first.
 */
export const SWAP_EXACT_IN = 0;
export const SWAP_PARTIAL_FILL = 1;

/** The most a token account holds, so the most a trade can pay or ask for. */
const U64_MAX = (1n << 64n) - 1n;

/**
 * A trade's network fee, in lamports: one signature, the member's, and no
 * priority fee.
 */
export const TRADE_FEE_LAMPORTS = 5_000n;

/** A Bench token and its pool (from the token's launch record). */
export type PoolRef = { mint: Address; pool: Address };

const text = (value: string): ReadonlyUint8Array =>
  new TextEncoder().encode(value);
const readonly = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.READONLY,
});
const writable = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.WRITABLE,
});
const signing = (
  signer: TransactionSigner,
  role: AccountRole.READONLY_SIGNER | AccountRole.WRITABLE_SIGNER
): AccountSignerMeta => ({ address: signer.address, role, signer });

async function damm(...seeds: ReadonlyUint8Array[]): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: DAMM_V2_PROGRAM_ADDRESS,
    seeds,
  });
  return found;
}

/**
 * The pool's own accounts a trade names: its two vaults, and DAMM v2's pool
 * authority and event authority, which are the same for every pool.
 */
export async function findPoolAccounts(ref: PoolRef): Promise<{
  tokenAVault: Address;
  tokenBVault: Address;
  poolAuthority: Address;
  eventAuthority: Address;
}> {
  const encoder = getAddressEncoder();
  const pool = encoder.encode(ref.pool);
  const [tokenAVault, tokenBVault, poolAuthority, eventAuthority] =
    await Promise.all([
      damm(text("token_vault"), encoder.encode(ref.mint), pool),
      damm(text("token_vault"), encoder.encode(WSOL_MINT_ADDRESS), pool),
      damm(text("pool_authority")),
      damm(text("__event_authority")),
    ]);
  return { tokenAVault, tokenBVault, poolAuthority, eventAuthority };
}

/** The member's two token accounts: their associated ones for the token and for wrapped SOL. */
export async function findTraderAccounts(
  wallet: Address,
  mint: Address
): Promise<{ tokens: Address; wsol: Address }> {
  const associated = async (of: Address) =>
    (
      await findAssociatedTokenPda({
        owner: wallet,
        mint: of,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )[0];
  const [tokens, wsol] = await Promise.all([
    associated(mint),
    associated(WSOL_MINT_ADDRESS),
  ]);
  return { tokens, wsol };
}

const transferData = getStructEncoder([
  ["instruction", getU32Encoder()],
  ["lamports", getU64Encoder()],
]);

/**
 * The System Program's transfer of `lamports` from `from`'s wallet to `to`,
 * encoded by hand: the app has no client for the System Program.
 */
export function getTransferInstruction(input: {
  from: TransactionSigner;
  to: Address;
  lamports: bigint;
}): Instruction {
  return {
    programAddress: SYSTEM_PROGRAM_ADDRESS,
    accounts: [
      signing(input.from, AccountRole.WRITABLE_SIGNER),
      writable(input.to),
    ],
    data: new Uint8Array(
      transferData.encode({
        instruction: TRANSFER_INSTRUCTION,
        lamports: input.lamports,
      })
    ),
  };
}

/** `SwapParameters2`: for the two modes here, the amount in, the least it may bring, the mode. */
const swapData = getStructEncoder([
  ["amount0", getU64Encoder()],
  ["amount1", getU64Encoder()],
  ["swapMode", getU8Encoder()],
]);

/** What one `swap2` is built from, besides the pool and the accounts. */
export type SwapInput = {
  /** Whose swap it is: they sign it, and it runs between their two token accounts. */
  trader: TransactionSigner;
  side: "buy" | "sell";
  /** Lamports for a buy, the token's base units for a sale. */
  amountIn: bigint;
  /**
   * The least the trader may receive, after the fee: the program refuses
   * the swap below it. With 0 it fills whatever the swap brings, nothing
   * included.
   */
  minimumOut: bigint;
  /**
   * The wrapped-SOL account that receives the referral share of the fee
   * (referral.ts), or null to name none. It has to exist: a swap that names
   * an account which isn't there fails.
   */
  referralAccount: Address | null;
  /** Exact in unless a script or a test asks for a partial fill. */
  mode?: typeof SWAP_EXACT_IN | typeof SWAP_PARTIAL_FILL;
};

/** `swap2` with its accounts in the IDL's order (anchor/idls/cp_amm.json). */
function swap2(
  ref: PoolRef,
  pool: Awaited<ReturnType<typeof findPoolAccounts>>,
  accounts: { tokens: Address; wsol: Address },
  input: SwapInput
): Instruction {
  const [from, to] =
    input.side === "buy"
      ? [accounts.wsol, accounts.tokens]
      : [accounts.tokens, accounts.wsol];
  return {
    programAddress: DAMM_V2_PROGRAM_ADDRESS,
    accounts: [
      readonly(pool.poolAuthority),
      writable(ref.pool),
      // What the trader pays from, and what they are paid into.
      writable(from),
      writable(to),
      writable(pool.tokenAVault),
      writable(pool.tokenBVault),
      readonly(ref.mint),
      readonly(WSOL_MINT_ADDRESS),
      signing(input.trader, AccountRole.READONLY_SIGNER),
      // The token's program and wrapped SOL's.
      readonly(TOKEN_PROGRAM_ADDRESS),
      readonly(TOKEN_PROGRAM_ADDRESS),
      // The referral account. Anchor wants an optional account that is left
      // out replaced by the program itself.
      input.referralAccount === null
        ? readonly(DAMM_V2_PROGRAM_ADDRESS)
        : writable(input.referralAccount),
      readonly(pool.eventAuthority),
      readonly(DAMM_V2_PROGRAM_ADDRESS),
    ],
    data: new Uint8Array([
      ...SWAP2_DISCRIMINATOR,
      ...swapData.encode({
        amount0: input.amountIn,
        amount1: input.minimumOut,
        swapMode: input.mode ?? SWAP_EXACT_IN,
      }),
    ]),
  };
}

/**
 * One `swap2` on the pool between the trader's two token accounts, and
 * nothing around it: the accounts must exist, and a buy's SOL must be
 * wrapped already. For the scripts and tests, which also trade without a
 * minimum and with a partial fill (scripts/lib/damm-trades.ts). A member's
 * trade is `getTradeInstructions`.
 */
export async function getSwap2Instruction(
  ref: PoolRef,
  input: SwapInput
): Promise<Instruction> {
  const [pool, accounts] = await Promise.all([
    findPoolAccounts(ref),
    findTraderAccounts(input.trader.address, ref.mint),
  ]);
  return swap2(ref, pool, accounts, input);
}

export type TradeInput = {
  /**
   * The member's wallet: it pays the fee, signs, and trades between its own
   * accounts. Give the transaction this same signer as its fee payer: Kit
   * refuses a transaction with two different signers for one address.
   */
  trader: TransactionSigner;
  side: "buy" | "sell";
  /** Lamports for a buy, the token's base units for a sale. */
  amountIn: bigint;
  /** What the trade must bring at least, or the program refuses it (quote.ts: minimumOut). */
  minimumOut: bigint;
  /** The treasury's wrapped-SOL account, if it exists (referral.ts); null to name none. */
  referralAccount: Address | null;
  /**
   * A sale of everything the member holds: their token account is closed
   * after it, and its rent is theirs again. The account must then be empty,
   * so the whole trade fails if `amountIn` isn't all of it. A buy takes no
   * notice of it.
   */
  sellsAll?: boolean;
  /**
   * The tip of a trade that goes privately through Jito (protection.ts:
   * protectionFor); null or absent for a trade that goes the normal way.
   */
  protection?: TradeProtection | null;
};

/**
 * A private trade's tip (jito/tip.ts: getTipInstruction), paid from the
 * member's wallet: named with the trade's own signer, as every other
 * instruction of the trade names the wallet. Within a trade's own limits,
 * which are narrower than a pull's: no tip of more is built.
 */
function tipOf(
  trader: TransactionSigner,
  protection: TradeProtection
): Instruction {
  if (
    protection.tipLamports < TRADE_MIN_TIP_LAMPORTS ||
    protection.tipLamports > TRADE_MAX_TIP_LAMPORTS
  )
    throw new RangeError(
      `A trade tips between ${TRADE_MIN_TIP_LAMPORTS} and ${TRADE_MAX_TIP_LAMPORTS} lamports`
    );
  const tip = getTipInstruction({
    payer: trader.address,
    tipAccount: protection.tipAccount,
    lamports: protection.tipLamports,
  });
  return {
    ...tip,
    accounts: [
      signing(trader, AccountRole.WRITABLE_SIGNER),
      ...(tip.accounts ?? []).slice(1),
    ],
  };
}

/**
 * Refuses a trade's amount or minimum that isn't between 1 and the largest
 * u64, with a RangeError: before anything of the trade is built, on either
 * AMM. A minimum of 0 would let the program take the member's SOL or
 * tokens and give nothing back.
 */
export function assertTradeAmounts(
  input: Pick<TradeInput, "amountIn" | "minimumOut">
): void {
  const { amountIn, minimumOut } = input;
  if (amountIn < 1n || amountIn > U64_MAX)
    throw new RangeError("Not an amount to trade");
  if (minimumOut < 1n || minimumOut > U64_MAX)
    throw new RangeError("A trade names the least it may bring");
}

/**
 * The instructions of one trade around its `swap`, in order: what the
 * member's wrapped SOL and token accounts need before and after it, and a
 * private trade's tip. The swap is the AMM's own (DAMM v2's `swap2` here,
 * DLMM Pro's `swap` in app/lib/amm/trade-instructions.ts) between the
 * member's associated token accounts for `mint` and for wrapped SOL; what
 * is around it is the same on either.
 *
 * A buy of `amountIn` lamports:
 * 1. the member's token account, created if it is missing;
 * 2. their wrapped-SOL account, created if it is missing;
 * 3. `amountIn` lamports from the wallet into the wrapped-SOL account;
 * 4. `sync_native`, which makes them wrapped SOL;
 * 5. the swap;
 * 6. the wrapped-SOL account closed: its rent is SOL in the wallet again.
 *
 * A sale of `amountIn` base units:
 * 1. the member's wrapped-SOL account, created if it is missing;
 * 2. the swap;
 * 3. the wrapped-SOL account closed: the SOL received, and the account's
 *    rent, are in the wallet;
 * 4. with `sellsAll`, the token account closed: its rent comes back too.
 *
 * With a `protection`, either ends with the tip, last in the transaction as
 * Bench's tips always are (jito/tip.ts). It is paid only if the trade lands.
 *
 * Both accounts are the member's associated token accounts. Each is created
 * by an instruction that does nothing where the account exists, so a trade
 * doesn't depend on what the page last read.
 *
 * Throws for a tip outside a trade's limits (TRADE_MIN_TIP_LAMPORTS to
 * TRADE_MAX_TIP_LAMPORTS) or to an account that isn't one of Jito's
 * (jito/tip.ts). The amounts are `assertTradeAmounts`'s to check.
 */
export async function wrapTradeSwap(
  mint: Address,
  input: TradeInput,
  swap: Instruction
): Promise<Instruction[]> {
  const { trader, side, amountIn } = input;
  const accounts = await findTraderAccounts(trader.address, mint);
  const create = (account: Address, of: Address): Instruction =>
    getCreateAssociatedTokenIdempotentInstruction({
      payer: trader,
      ata: account,
      owner: trader.address,
      mint: of,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
  const close = (account: Address): Instruction =>
    getCloseAccountInstruction({
      account,
      destination: trader.address,
      owner: trader,
    });
  // Closing the wrapped-SOL account pays everything in it to the wallet: what
  // the swap left or brought, the account's rent, and any wrapped SOL the
  // member held there for another reason. That is unwrapped with the rest;
  // it is their SOL either way.
  const closeWsol = close(accounts.wsol);
  const tip = input.protection ? [tipOf(trader, input.protection)] : [];

  if (side === "buy")
    return [
      create(accounts.tokens, mint),
      create(accounts.wsol, WSOL_MINT_ADDRESS),
      getTransferInstruction({
        from: trader,
        to: accounts.wsol,
        lamports: amountIn,
      }),
      getSyncNativeInstruction({ account: accounts.wsol }),
      swap,
      closeWsol,
      ...tip,
    ];
  return [
    create(accounts.wsol, WSOL_MINT_ADDRESS),
    swap,
    closeWsol,
    ...(input.sellsAll ? [close(accounts.tokens)] : []),
    ...tip,
  ];
}

/**
 * The instructions of one trade on DAMM v2, in order: DAMM v2's `swap2`,
 * exact in, with what wrapped SOL and a private trade's tip need around it
 * (`wrapTradeSwap`, which lists them).
 *
 * Throws a RangeError for an amount or a minimum that isn't between 1 and
 * the largest u64 (`assertTradeAmounts`). And throws for a tip outside a
 * trade's limits (TRADE_MIN_TIP_LAMPORTS to TRADE_MAX_TIP_LAMPORTS) or to
 * an account that isn't one of Jito's (jito/tip.ts).
 */
export async function getTradeInstructions(
  ref: PoolRef,
  input: TradeInput
): Promise<Instruction[]> {
  assertTradeAmounts(input);
  const { trader, side, amountIn, minimumOut } = input;
  const [pool, accounts] = await Promise.all([
    findPoolAccounts(ref),
    findTraderAccounts(trader.address, ref.mint),
  ]);
  const swap = swap2(ref, pool, accounts, {
    trader,
    side,
    amountIn,
    minimumOut,
    referralAccount: input.referralAccount,
    mode: SWAP_EXACT_IN,
  });
  return wrapTradeSwap(ref.mint, input, swap);
}

/**
 * The lamports a trade needs in the wallet besides what it trades with, for
 * the page's "not enough SOL" check before anything is signed. A buy of
 * `amountIn` lamports goes through with `amountIn + needed` in the wallet, a
 * sale with `needed`.
 *
 * - `needed`: the network fee, and the rent of each account the trade
 *   creates: the wrapped-SOL account, and for a buy the member's token
 *   account. `tokenAccountRent` is what the cluster asks for a token
 *   account (165 bytes); both accounts are that size. A trade that goes
 *   privately pays its tip as well (`tipLamports`; before the press the
 *   most it can be: protection.ts, tipToCount), which the page counts as
 *   part of the network fee.
 * - `returned`: the part of `needed` that is in the wallet again when the
 *   trade has landed: the rent of the wrapped-SOL account it created, which
 *   it closes. So `needed - returned` is what the trade costs besides the
 *   trading: the fee, and on a first buy the token account's rent, which
 *   stays in that account until a sale of everything closes it.
 *
 * Not in here:
 * - What closing an account the trade didn't create pays the wallet on top:
 *   the lamports of a wrapped-SOL account that was there already, and after
 *   a sale of everything the token account's rent.
 * - The wallet's own rent minimum. Solana takes a fee only from a wallet
 *   that keeps that minimum afterwards (or nothing at all), which matters
 *   to a wallet within the fee of it: its trade fails in the simulation.
 * - A priority fee: a trade made on Bench carries none.
 */
export function tradeCosts(input: {
  side: "buy" | "sell";
  hasTokenAccount: boolean;
  hasWsolAccount: boolean;
  tokenAccountRent: bigint;
  /** The tip of a trade that goes privately; none by default. */
  tipLamports?: bigint;
}): { needed: bigint; returned: bigint } {
  // A sale's token account is there, or there is nothing to sell.
  const kept =
    input.side === "buy" && !input.hasTokenAccount
      ? input.tokenAccountRent
      : 0n;
  const lent = input.hasWsolAccount ? 0n : input.tokenAccountRent;
  const fee = TRADE_FEE_LAMPORTS + (input.tipLamports ?? 0n);
  return { needed: fee + kept + lent, returned: lent };
}
