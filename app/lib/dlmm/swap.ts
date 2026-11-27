/**
 * The one instruction of Meteora DLMM Pro a trade is: `swap`, between the
 * trader's own two token accounts, on a Bench token's pool. This is only
 * the swap: what wrapped SOL needs around it is the trade's
 * (../trade/instructions.ts: wrapTradeSwap).
 *
 * `swap` takes an amount and the least it may bring, and fills the whole
 * amount or nothing. Beside its own accounts it names:
 * - the tick arrays the swap walks, in its order, writable (pool.ts:
 *   swapTickArraysOf, the SDK's tickArraysForSwap);
 * - the pool's bitmap extension, if and only if the pool says it has one:
 *   the SDK's own rule ("the flag alone decides"). A stranger can give any
 *   pool one. By the SDK's notes a swap that names one that doesn't exist
 *   fails, and the program looks one up only in a pool that says it has
 *   it;
 * - a referral account, if the trade has one: it gets a part of Meteora's
 *   cut of the fee (fee.ts: splitFee), never of the trader's money.
 * An optional account that is left out is replaced by the program itself,
 * which is how Anchor reads "none".
 *
 * Built by hand from DLMM Pro's interface file
 * (anchor/idls/dlmm_pro.json, the SDK's own): no Meteora SDK,
 * which needs web3.js v1, and no generated client (program.ts says why).
 * swap.test.ts holds the instruction, account by account and byte by byte,
 * to the one the SDK's own client builds for the same trade
 * (sdk-parity.vectors.json).
 *
 * No server-only code and no Node API: it runs in a browser.
 */
import {
  AccountRole,
  getStructEncoder,
  getU32Encoder,
  getU64Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import { findTraderAccounts } from "../trade/instructions";
import {
  findDlmmBitmapExtensionAddress,
  findDlmmOracleAddress,
  findDlmmTickArrayAddress,
} from "./addresses";
import { swapTickArraysOf, type DlmmBenchPool } from "./pool";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
  SWAP_DISCRIMINATOR,
} from "./program";

/** The most a token account holds, so the most a trade can pay or ask for. */
const U64_MAX = (1n << 64n) - 1n;

/**
 * `swap`'s data after its discriminator: `SwapParameters` (the amount in,
 * the least it may bring), then `RemainingAccountsInfo`, a list that says
 * which of the accounts after the instruction's own are for a token's
 * transfer hook. A Bench token has none, so the list is empty: its length.
 */
const swapData = getStructEncoder([
  ["inputAmount", getU64Encoder()],
  ["minimumOutputAmount", getU64Encoder()],
  ["remainingAccountsSlices", getU32Encoder()],
]);

const readonly = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.READONLY,
});
const writable = (account: Address): AccountMeta => ({
  address: account,
  role: AccountRole.WRITABLE,
});

/** What one `swap` is built from, besides the pool. */
export type DlmmSwapInput = {
  /** Whose swap it is: they sign it, and it runs between their two token accounts. */
  trader: TransactionSigner;
  side: "buy" | "sell";
  /** Lamports for a buy, the token's base units for a sale. */
  amountIn: bigint;
  /**
   * The least the trader may receive, after the fee: the program refuses
   * the swap below it (ExceededSlippage, 6019).
   */
  minimumOut: bigint;
  /**
   * The wrapped-SOL account that receives the referral's part of the fee,
   * or null to name none. It has to exist.
   */
  referralAccount: Address | null;
  /**
   * The tick arrays to name, as their indexes, in the order the swap walks
   * them. Left out, they are the ones the pool's state asks for
   * (pool.ts: swapTickArraysOf), which is what Meteora's SDK names.
   */
  tickArrayIndexes?: readonly number[];
  /**
   * The trader's wrapped-SOL account the swap pays from (a buy) or into (a
   * sale). Left out, their associated one. A trade on Bench names its own
   * (app/lib/trade/instructions.ts: findTradeWsolAccount).
   */
  wsolAccount?: Address;
  /**
   * The trader's token account of the mint the swap pays into (a buy) or
   * from (a sale). Left out, their associated one. A sale on Bench names
   * another of theirs where that can't be used (app/lib/trade/chain.ts:
   * TradeMember.sellFrom).
   */
  tokenAccount?: Address;
};

/**
 * One `swap` on the pool between the trader's associated token account for
 * the token and their wrapped-SOL account (`wsolAccount`, or their
 * associated one), and nothing around it: the accounts must exist, and a
 * buy's SOL must be wrapped already.
 *
 * Throws a RangeError for an amount that isn't between 1 and the largest
 * u64, or a minimum that isn't between 0 and it.
 */
export async function getDlmmSwapInstruction(
  pool: DlmmBenchPool,
  input: DlmmSwapInput
): Promise<Instruction> {
  const { trader, side, amountIn, minimumOut } = input;
  if (amountIn < 1n || amountIn > U64_MAX)
    throw new RangeError("Not an amount to trade");
  if (minimumOut < 0n || minimumOut > U64_MAX)
    throw new RangeError("Not a least amount to receive");

  const indexes = input.tickArrayIndexes ?? swapTickArraysOf(pool, side);
  const [accounts, oracle, bitmapExtension, tickArrays] = await Promise.all([
    findTraderAccounts(trader.address, pool.mint),
    findDlmmOracleAddress(pool.address),
    pool.bitmapExtensionInitialized
      ? findDlmmBitmapExtensionAddress(pool.address)
      : null,
    Promise.all(
      indexes.map((index) => findDlmmTickArrayAddress(pool.address, index))
    ),
  ]);
  const wsol = input.wsolAccount ?? accounts.wsol;
  const tokens = input.tokenAccount ?? accounts.tokens;
  const [from, to] = side === "buy" ? [wsol, tokens] : [tokens, wsol];
  const signer: AccountSignerMeta = {
    address: trader.address,
    role: AccountRole.READONLY_SIGNER,
    signer: trader,
  };
  return {
    programAddress: DLMM_PRO_PROGRAM_ADDRESS,
    // In the interface file's order.
    accounts: [
      writable(pool.address),
      readonly(DLMM_POOL_AUTHORITY_ADDRESS),
      bitmapExtension === null
        ? readonly(DLMM_PRO_PROGRAM_ADDRESS)
        : writable(bitmapExtension),
      writable(pool.reserveX),
      writable(pool.reserveY),
      // What the trader pays from, and what they are paid into.
      writable(from),
      writable(to),
      input.referralAccount === null
        ? readonly(DLMM_PRO_PROGRAM_ADDRESS)
        : writable(input.referralAccount),
      readonly(pool.mint),
      readonly(WSOL_MINT_ADDRESS),
      writable(oracle),
      signer,
      // The token's program and wrapped SOL's.
      readonly(TOKEN_PROGRAM_ADDRESS),
      readonly(TOKEN_PROGRAM_ADDRESS),
      readonly(MEMO_PROGRAM_ADDRESS),
      readonly(DLMM_EVENT_AUTHORITY_ADDRESS),
      readonly(DLMM_PRO_PROGRAM_ADDRESS),
      // The tick arrays the swap walks.
      ...tickArrays.map(writable),
    ],
    data: new Uint8Array([
      ...SWAP_DISCRIMINATOR,
      ...swapData.encode({
        inputAmount: amountIn,
        minimumOutputAmount: minimumOut,
        remainingAccountsSlices: 0,
      }),
    ]),
  };
}
