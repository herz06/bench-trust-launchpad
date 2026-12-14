/**
 * Trading a token on Meteora DLMM Pro, end to end on the DLMM Pro surfnet
 * (helpers.ts), through the trade box's own code: the state it reads
 * (app/lib/trade/chain.ts), its quotes and refusals (app/lib/amm/trade.ts,
 * app/lib/trade/plan.ts), the instructions it builds
 * (app/lib/amm/trade-instructions.ts), and the trades list's reader
 * (app/lib/chain/pool-swaps.ts). Every trade is signed by the trader alone,
 * who pays the fee, and sent as a version 1 transaction; no Bench server and
 * no Bench program is in a trade's path.
 *
 * On one token, one trade after the other:
 * - A first buy creates both of the trader's accounts. Buys from 0.001 SOL
 *   to 100 SOL and sales that bring as much fill exactly as quoted, by DLMM
 *   Pro's own account of each swap: what the trader received, the fee and
 *   its parts, and the price afterwards. The wallet's SOL is what it was,
 *   less what was paid or plus what was received, less the network fee and,
 *   the first time, the token account's rent. No wrapped-SOL account is
 *   left. A sale of everything closes the token account: its rent is back.
 * - A buy that crosses a fee step pays the fee of the price it started at,
 *   on all of it. The steps are counted from the floor's price, the start
 *   at 100.017 SOL of market cap.
 * - A trade whose price moved against it by just under 2.5% since the quote
 *   still fills. One whose price moved by just over is refused by DLMM Pro,
 *   and costs the fee and nothing else. A buy and a sale.
 * - A sale that brings nothing has no quote and isn't built: DLMM Pro
 *   would fill it, and takes the tokens for nothing when it is sent
 *   without a minimum.
 * - A wallet holding exactly what `tradeCosts` says can trade, and with one
 *   lamport less it can't. Wrapped SOL the member already held is unwrapped
 *   by the trade. What `tradeCosts` leaves out, the wallet's own rent
 *   minimum, stops a trade before any program runs.
 * - A trade that names a referral account which doesn't exist fails. Once
 *   the account exists it receives a fifth of Meteora's tenth of each fee,
 *   and changes nothing for the trader. A trade that names none still fills.
 * - The token's own owner can trade like anyone: the program doesn't know
 *   them from a holder. That they don't is the page's rule.
 *
 * On tokens of their own:
 * - Buys and sales across the boundary between the floor's tick array and
 *   the next, both ways; the trades list reads back what was sent.
 * - The race that settles which tick arrays a buy names: a buy built while
 *   the price is above that boundary lands after another member's sale has
 *   taken the price back below it; one built on Meteora's SDK's rule (the
 *   top's array alone) is refused.
 * - A buy whose price moved far more than its slippage before it landed is
 *   refused, in the box's words.
 * - A trade made the page's way still fills when someone else's buy lands
 *   while the member signs: its limits are what its simulation used plus
 *   headroom.
 * - Every trade a version 1 transaction that cost its trader 5,000 lamports.
 *
 * What a pool takes after a pull is in pull.e2e.test.ts.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/trade.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  AuthorityType,
  getApproveInstruction,
  getCreateAssociatedTokenIdempotentInstructionAsync,
  getSetAuthorityInstruction,
  getSyncNativeInstruction,
} from "@solana-program/token";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  decompileTransactionMessage,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  generateKeyPairSigner,
  getBase58Encoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  fetchGlobal,
  findGlobalPda,
  getSetTreasuryInstructionAsync,
} from "@/app/generated/bench";
import { tradeErrorMessageOn } from "@/app/lib/amm/trade-errors";
import { getTradeInstructionsFor } from "@/app/lib/amm/trade-instructions";
import {
  feeNumeratorOn,
  maxSellTokensOn,
  quoteBuyOn,
  quoteSellOn,
  type TradeQuote,
} from "@/app/lib/amm/trade";
import type { TokenVenue } from "@/app/lib/amm/venue";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "@/app/lib/chain/loaded-data";
import { tradesOf } from "@/app/lib/chain/pool-swaps";
import {
  toWatchTransaction,
  type RpcTransaction,
  type WatchInstruction,
} from "@/app/lib/chain/transactions";
import {
  decodeDlmmSwapEvent,
  type DlmmSwapEvent,
} from "@/app/lib/dlmm/accounts";
import { swapTickArraysOf, type DlmmBenchPool } from "@/app/lib/dlmm/pool";
import {
  DLMM_EXCEEDED_SLIPPAGE,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "@/app/lib/dlmm/program";
import { feeSharesOf } from "@/app/lib/dlmm/quote";
import { getDlmmSwapInstruction } from "@/app/lib/dlmm/swap";
import { tickArrayIndexOf } from "@/app/lib/dlmm/ticks";
import {
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "@/app/lib/launch-addresses";
import {
  computeUnitBudget,
  loadedDataBudget,
  TransactionSimulationError,
} from "@/app/lib/pull-keys/transactions";
import { createTradeChainReader, loadTradeState } from "@/app/lib/trade/chain";
import { makeTrade } from "@/app/lib/trade/client";
import { TradeSendError } from "@/app/lib/trade/send";
import { createTradeNetwork } from "@/app/lib/trade/send";
import {
  findReceiveAccount,
  findTradeWsolAccount,
  findTraderAccounts,
  getTransferInstruction,
  newTradeWsolSeed,
  receiveSeedOf,
  TRADE_FEE_LAMPORTS,
  tradeCosts,
  wrapTradeSwap,
  type TradeInput,
} from "@/app/lib/trade/instructions";
import { DEFAULT_SLIPPAGE_BPS, minimumOut } from "@/app/lib/trade/quote";
import { findReferralAccount } from "@/app/lib/trade/referral";
import { dlmmSwapEventsOf } from "../../scripts/lib/dlmm-devnet-launch";
import {
  createDlmmWorld,
  RPC,
  SOL,
  TIMEOUT_MS,
  type DlmmWorld,
} from "./helpers";

const world: DlmmWorld = RPC
  ? await createDlmmWorld("trade")
  : (null as unknown as DlmmWorld);

/** What the trades on the one token are sized by, smallest first: 0.001 SOL to 100 SOL. */
const SIZES = [SOL / 1_000n, SOL / 100n, SOL / 10n, SOL, 10n * SOL, 100n * SOL];
/** The deposit into that token's trusted sale: what its launch buys with. */
const DEPOSIT = SOL / 100n;
/** A token account's size: what its rent is asked for. */
const TOKEN_ACCOUNT_SIZE = 165n;
/**
 * The limits of a trade that is sent although its simulation fails, or
 * that is built now and sent later, to see what the chain does with it.
 */
const UNMEASURED_LIMITS = {
  computeUnitLimit: 400_000,
  loadedAccountsDataSizeLimit: SEVERAL_PROGRAMS_LOADED_DATA_LIMIT,
};

/** DLMM Pro's errors a trade can meet (anchor/idls/dlmm_pro.json). */
const EXCEEDED_SLIPPAGE = {
  name: "ExceededSlippage",
  code: DLMM_EXCEEDED_SLIPPAGE,
};
/** Anchor's own error, which DLMM Pro gives for a referral account that isn't there. */
const ACCOUNT_NOT_INITIALIZED = { name: "AccountNotInitialized", code: 3012 };

/** A trade as a test asks for it: everything of `TradeInput` but who trades. */
/** A trade as the box asks for it; the trade's own wrapped-SOL account is drawn when it is built (`prepare`). */
type Order = Omit<TradeInput, "trader" | "wsol">;

/** What a trade can change, as the chain has it at one moment. */
type Look = {
  /** The wallet's SOL. */
  sol: bigint;
  /** What the wallet's token account holds; null if there is none. */
  tokens: bigint | null;
  /** The lamports in the wallet's wrapped-SOL account; null if there is none. */
  wsol: bigint | null;
  /** The pool as the trade box reads it. */
  pool: DlmmBenchPool;
  /** What the pool's two accounts hold: its tokens and its wrapped SOL. */
  reserveTokens: bigint;
  reserveSol: bigint;
  /** The wrapped SOL in the referral account; null if there is none. */
  referral: bigint | null;
};

/** What became of a transaction that was sent. */
type Landed = {
  signature: Signature;
  /** Null if it went through. */
  err: unknown;
  fee: bigint;
  computeUnits: bigint;
  logs: readonly string[];
  version: unknown;
  /** Every instruction that ran in it, the ones other programs called included. */
  instructions: readonly WatchInstruction[];
};

/** The error a program ended with, by its name and number in Anchor's own log line; null if the logs hold none. */
function anchorError(
  logs: readonly string[]
): { name: string; code: number } | null {
  for (const line of logs) {
    const found = /Error Code: (\w+)\. Error Number: (\d+)\./.exec(line);
    if (found) return { name: found[1], code: Number(found[2]) };
  }
  return null;
}

/** Which instruction a failed transaction ended in, and with which of its program's errors. */
function instructionError(
  err: unknown
): { index: number; code: number | null } | null {
  const failed = (
    err as { InstructionError?: readonly [number | bigint, unknown] } | null
  )?.InstructionError;
  if (!failed) return null;
  const custom = (failed[1] as { Custom?: number | bigint } | null)?.Custom;
  return {
    index: Number(failed[0]),
    code: custom === undefined ? null : Number(custom),
  };
}

/** The largest value from 0 to `high` that `holds`, where 0 holds, `high` doesn't, and nothing above a value that doesn't. */
function largest(high: bigint, holds: (value: bigint) => boolean): bigint {
  let low = 0n;
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (holds(middle)) low = middle;
    else high = middle;
  }
  return low;
}

/**
 * The pool as a buy of `lamportsIn`, or a sale of `tokens`, would leave it,
 * as far as a quote reads it: the price moves along the range, whose
 * liquidity is active from the floor's tick up. Neither is for a sale that
 * lands exactly on the floor, after which nothing is active.
 */
const afterBuy = (pool: DlmmBenchPool, lamportsIn: bigint): DlmmBenchPool =>
  lamportsIn === 0n
    ? pool
    : {
        ...pool,
        sqrtPrice: quoteBuyOn(pool, lamportsIn)!.nextSqrtPrice,
        activeLiquidity: pool.liquidity,
        tickCurrent: Math.max(pool.tickCurrent, pool.floor.tick),
      };
const afterSale = (pool: DlmmBenchPool, tokens: bigint): DlmmBenchPool =>
  tokens === 0n
    ? pool
    : { ...pool, sqrtPrice: quoteSellOn(pool, tokens)!.nextSqrtPrice };

/** The fewest tokens whose sale brings at least `lamportsOut`, by the quote. */
function tokensFor(pool: DlmmBenchPool, lamportsOut: bigint): bigint {
  const most = maxSellTokensOn(pool);
  if ((quoteSellOn(pool, most)?.amountOut ?? 0n) < lamportsOut)
    throw new Error(`the pool can't pay ${lamportsOut} lamports`);
  // The largest sale that still brings less, and one base unit more.
  return (
    largest(
      most,
      (tokens) =>
        tokens === 0n ||
        (quoteSellOn(pool, tokens)?.amountOut ?? 0n) < lamportsOut
    ) + 1n
  );
}

const sol = (amount: bigint) =>
  `${amount / SOL}.${(amount % SOL).toString().padStart(9, "0")} SOL`;

describe.skipIf(!RPC)("a token on DLMM Pro: trades", () => {
  /** Every trade this run saw land, filled or refused. */
  const landedTrades: Landed[] = [];
  /** Compute units and bytes of the trades the report names. */
  const measured = new Map<string, { computeUnits: bigint; bytes: number }>();
  let walletMinimum = 0n;
  let tokenAccountRent = 0n;
  /** This run's treasury, and its wrapped-SOL account: where the referral share goes once it exists. */
  let treasury: Address;
  let referral: Address;
  /** The one token most trades here are made on, one after the other. */
  let main: Token;
  /** Not members: wallets that trade on the pools, as anyone can. */
  let alice: KeyPairSigner;
  let bob: KeyPairSigner;

  beforeAll(async () => {
    await world.prepare();
    walletMinimum = await world.rpc
      .getMinimumBalanceForRentExemption(0n)
      .send();
    tokenAccountRent = await world.rpc
      .getMinimumBalanceForRentExemption(TOKEN_ACCOUNT_SIZE)
      .send();
    // This run's own treasury: its wrapped-SOL account, which doesn't exist
    // yet, is the referral account.
    treasury = (await generateKeyPairSigner()).address;
    await world.send(
      world.admin,
      await getSetTreasuryInstructionAsync({ admin: world.admin, treasury })
    );
    expect(
      (
        await fetchGlobal(
          world.rpc,
          (await findGlobalPda())[0],
          world.atConfirmed
        )
      ).data.treasury
    ).toBe(treasury);
    referral = await findReferralAccount(treasury);
    main = await launchedToken("main", [DEPOSIT]);
    alice = await world.wallet(400n * SOL);
    bob = await world.wallet(400n * SOL);
  }, TIMEOUT_MS);

  /** A launched token's number, mint and pool, as the trade box is handed them. */
  async function launchedToken(label: string, deposits: readonly bigint[]) {
    const token = await world.launched(label, deposits);
    const { number } = await world.tokenState(token.owner);
    const { record } = await world.dlmmPool(token.mint);
    return { ...token, number, pool: record.pool };
  }
  type Token = Awaited<ReturnType<typeof launchedToken>>;

  /**
   * The trade box's state for `trader` on `token`, as the page reads it:
   * with the treasury in Bench's settings, so the referral account it names
   * is the one a page would name.
   */
  async function stateOf(trader: Address, token: Token) {
    const state = await loadTradeState(createTradeChainReader(RPC!), {
      programId: BENCH_PROGRAM_ADDRESS,
      number: token.number,
      mint: token.mint,
      pool: token.pool,
      member: {
        wallet: trader,
        ...(await findTraderAccounts(trader, token.mint)),
      },
      treasury,
    });
    if (!state) throw new Error("the trade box reads no state");
    expect(state.venue.amm).toBe("dlmm");
    return state as typeof state & { venue: TokenVenue; pool: DlmmBenchPool };
  }

  /**
   * The referral account a page names: the treasury's wrapped-SOL account
   * if it is there and is what a swap can pay into, otherwise none.
   */
  const referralAsThePage = async (token: Token): Promise<Address | null> =>
    (await stateOf(alice.address, token)).referralAccount;

  /** Everything a trade of `trader` on `token` can change. */
  async function look(trader: Address, token: Token): Promise<Look> {
    const { pool } = await stateOf(trader, token);
    const mine = await findTraderAccounts(trader, token.mint);
    return {
      sol: await world.balance(trader),
      tokens: (await world.tokenAccount(mine.tokens))?.amount ?? null,
      wsol: (await world.account(mine.wsol))
        ? await world.balance(mine.wsol)
        : null,
      pool,
      reserveTokens: (await world.tokenAccount(pool.reserveX))?.amount ?? 0n,
      reserveSol: (await world.tokenAccount(pool.reserveY))?.amount ?? 0n,
      referral: (await world.tokenAccount(referral))?.amount ?? null,
    };
  }

  /** `instructions` as one version 1 transaction of `signer`'s, its limits fixed: built now, sent later. */
  async function prebuilt(
    signer: KeyPairSigner,
    instructions: readonly Instruction[]
  ) {
    const { value: lifetime } = await world.rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    const message = setTransactionMessageConfig(
      UNMEASURED_LIMITS,
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions([...instructions], m)
      )
    );
    return await signTransactionMessageWithSigners(message);
  }
  type Signed = Awaited<ReturnType<typeof prebuilt>>;

  /** A trade's transaction, signed and not yet sent. */
  type Prepared = {
    transaction: Signed;
    signature: Signature;
    /** Its size as it goes over the wire. */
    bytes: number;
    instructions: number;
  };

  /** A trade's own wrapped-SOL account, as the page draws one: a new seed, and a token account's rent. */
  const ownWsol = () => ({ seed: newTradeWsolSeed(), rent: tokenAccountRent });

  /**
   * A trade's transaction as a member's browser makes it: the instructions
   * the trade box builds from the state it read just now, in a version 1
   * message, the trader its fee payer and only signer, both resource limits
   * measured by a simulation with the headroom Bench's other transactions
   * take. Throws `TransactionSimulationError` if the simulation fails: a
   * browser stops there, with nothing signed. With `limits`, nothing is
   * simulated.
   */
  async function prepare(
    trader: KeyPairSigner,
    token: Token,
    order: Order,
    limits?: { computeUnitLimit: number; loadedAccountsDataSizeLimit: number }
  ): Promise<Prepared> {
    const state = await stateOf(trader.address, token);
    const instructions = await getTradeInstructionsFor(
      state.venue,
      state.pool,
      { ...order, trader, wsol: ownWsol() }
    );
    const { value: lifetime } = await world.rpc
      .getLatestBlockhash({ commitment: "confirmed" })
      .send();
    const message = pipe(
      createTransactionMessage({ version: 1 }),
      (m) => setTransactionMessageFeePayerSigner(trader, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
      (m) => fillTransactionMessageProvisoryResourceLimits(m)
    );
    let budget = limits;
    if (!budget) {
      let simulated;
      try {
        simulated = await estimateResourceLimitsFactory({ rpc: world.rpc })(
          message
        );
      } catch (error) {
        throw new TransactionSimulationError(error);
      }
      budget = {
        computeUnitLimit: computeUnitBudget(simulated.computeUnitLimit),
        loadedAccountsDataSizeLimit: loadedDataBudget(
          simulated.loadedAccountsDataSizeLimit
        ),
      };
    }
    const transaction = await signTransactionMessageWithSigners(
      setTransactionMessageConfig(budget, message)
    );
    // The trader's signature and no other; a version 1 message.
    expect(Object.keys(transaction.signatures)).toEqual([trader.address]);
    expect(
      getCompiledTransactionMessageDecoder().decode(transaction.messageBytes)
        .version
    ).toBe(1);
    return {
      transaction,
      signature: getSignatureFromTransaction(transaction),
      bytes: getBase64Encoder().encode(
        getBase64EncodedWireTransaction(transaction)
      ).length,
      instructions: instructions.length,
    };
  }

  /**
   * The swap a signed trade would make if it landed now, by the node's
   * simulation of it: DLMM Pro reports each swap by calling itself. In a
   * simulation the node names a called instruction's program by its
   * address and gives its data in base58, or, for a program it knows,
   * gives the instruction already read, without data.
   */
  async function simulatedSwap(
    prepared: Prepared,
    pool: Address
  ): Promise<DlmmSwapEvent> {
    const { value } = await world.rpc
      .simulateTransaction(
        getBase64EncodedWireTransaction(prepared.transaction),
        { commitment: "confirmed", encoding: "base64", innerInstructions: true }
      )
      .send();
    expect(value.err).toBeNull();
    const events: DlmmSwapEvent[] = [];
    for (const group of value.innerInstructions ?? [])
      for (const called of group.instructions) {
        if (
          !("data" in called) ||
          typeof called.data !== "string" ||
          !("programId" in called) ||
          called.programId !== DLMM_PRO_PROGRAM_ADDRESS
        )
          continue;
        const event = decodeDlmmSwapEvent(
          new Uint8Array(getBase58Encoder().encode(called.data))
        );
        if (event && event.pool === pool) events.push(event);
      }
    expect(events).toHaveLength(1);
    return events[0];
  }

  /**
   * Sends a signed trade and reads back what became of it, failed or not.
   * Without the node's own simulation first, unless `preflight` asks for
   * it: a trade that is meant to land and fail must get past the node.
   */
  async function land(
    transaction: Signed,
    options: { preflight?: boolean } = {}
  ): Promise<Landed> {
    const signature = getSignatureFromTransaction(transaction);
    await world.rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
        skipPreflight: !options.preflight,
      })
      .send();
    return landed(signature);
  }

  /** What became of a transaction that was sent: read back from the chain, failed or not. */
  async function landed(signature: Signature): Promise<Landed> {
    for (let attempt = 0; attempt < 240; attempt += 1) {
      const found = await world.transaction(signature);
      if (found?.meta) {
        const result: Landed = {
          signature,
          err: found.meta.err,
          fee: BigInt(found.meta.fee),
          computeUnits: BigInt(found.meta.computeUnitsConsumed ?? 0n),
          logs: found.meta.logMessages ?? [],
          version: found.version,
          instructions:
            toWatchTransaction(signature, found as unknown as RpcTransaction)
              .instructions ?? [],
        };
        landedTrades.push(result);
        return result;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`${signature} didn't land`);
  }

  /** A landed transaction's trades on `pool`, as the trades list reads them. */
  async function tradesIn(signature: Signature, pool: Address) {
    const found = await world.transaction(signature);
    if (!found) throw new Error("the transaction isn't served");
    return tradesOf(
      toWatchTransaction(signature, found as unknown as RpcTransaction),
      pool
    );
  }

  /**
   * Holds a trade that filled against its quote: `quote` is the quote from
   * the pool as it stood just before the trade landed (`before.pool`),
   * `order` what was sent. The fill, the fee and the price are the quote's;
   * the tokens and the SOL moved between the trader and the pool and
   * nowhere else; and the wallet paid the network fee, and the token
   * account's rent if this trade created it.
   */
  function expectFill(
    token: Token,
    order: Order,
    quote: TradeQuote,
    before: Look,
    after: Look,
    result: Landed
  ) {
    const buy = order.side === "buy";
    expect(result.err).toBeNull();
    expect(result.version).toBe(1);
    expect(result.fee).toBe(TRADE_FEE_LAMPORTS);

    // The instruction that ran is DLMM Pro's `swap`. DLMM Pro's own account
    // of it: the whole amount taken, from the price the pool stood at, and
    // the fill, the fee and the price the quote gave. A Bench pool takes
    // its fee in SOL: from what a buy pays in, and from what a sale pays
    // out.
    expect(result.logs).toContain("Program log: Instruction: Swap");
    const events = dlmmSwapEventsOf(result.instructions, token.pool);
    expect(events).toHaveLength(1);
    const [event] = events;
    expect({
      sale: event.swapForY,
      amountIn: event.amountIn,
      amountLeft: event.amountLeft,
      amountOut: event.amountOut,
      feeLamports:
        event.mmFee +
        event.protocolFee +
        event.hostFee +
        event.partnerFee +
        event.limitOrderFee,
      priceBefore: event.preSqrtPrice,
      priceAfter: event.postSqrtPrice,
      feeFromWhatIsPaidIn: event.feesOnInput,
      feeInTokens: event.feesOnTokenX,
    }).toEqual({
      sale: !buy,
      amountIn: order.amountIn,
      amountLeft: 0n,
      amountOut: quote.amountOut,
      feeLamports: quote.feeLamports,
      priceBefore: before.pool.sqrtPrice,
      priceAfter: quote.nextSqrtPrice,
      feeFromWhatIsPaidIn: buy,
      feeInTokens: false,
    });
    expect(quote.amountOut >= order.minimumOut).toBe(true);
    expect(quote.feeNumerator).toBe(feeNumeratorOn(before.pool));

    // The pool: only the price moved, to where the quote said.
    expect(after.pool.sqrtPrice).toBe(quote.nextSqrtPrice);
    expect(after.pool.liquidity).toBe(before.pool.liquidity);

    // The fee: in a pool through a config Meteora's part is a tenth, and of
    // that the referral's a fifth where a referral account was named. The
    // rest is the program's position's; the partner (the program's PDA)
    // has no share, and no order has a part. The app's own split
    // (app/lib/dlmm/fee.ts) says the same.
    const named = order.referralAccount !== null;
    const meteora = quote.feeLamports / 10n;
    const referred = named ? meteora / 5n : 0n;
    const parts = {
      positions: quote.feeLamports - meteora,
      meteora: meteora - referred,
      referral: referred,
      partner: 0n,
    };
    expect({
      positions: event.mmFee,
      meteora: event.protocolFee,
      referral: event.hostFee,
      partner: event.partnerFee,
    }).toEqual(parts);
    expect(event.limitOrderFee).toBe(0n);
    expect(feeSharesOf(before.pool, quote, named)).toEqual(parts);
    expect((after.referral ?? 0n) - (before.referral ?? 0n)).toBe(referred);

    // The tokens and the SOL, between the trader and the pool's two
    // accounts.
    const held = before.tokens ?? 0n;
    if (buy) {
      expect(after.tokens).toBe(held + quote.amountOut);
      expect(before.reserveTokens - after.reserveTokens).toBe(quote.amountOut);
      // The fee stays in the pool's SOL account, apart from the referral's
      // share, which is paid out at once.
      expect(after.reserveSol - before.reserveSol).toBe(
        order.amountIn - referred
      );
    } else {
      expect(after.tokens).toBe(order.sellsAll ? null : held - order.amountIn);
      if (order.sellsAll) expect(held).toBe(order.amountIn);
      expect(after.reserveTokens - before.reserveTokens).toBe(order.amountIn);
      expect(before.reserveSol - after.reserveSol).toBe(
        quote.amountOut + referred
      );
    }

    // The wallet: what was traded, the network fee, and the rent of the
    // token account the first time. The trade's own wrapped-SOL account is
    // gone, with everything that was in it; the member's associated one,
    // if they have one, is as it was: no trade touches it.
    const costs = tradeCosts({
      side: order.side,
      hasTokenAccount: before.tokens !== null,
      tokenAccountRent,
    });
    expect(costs.needed - costs.returned).toBe(
      TRADE_FEE_LAMPORTS +
        (buy && before.tokens === null ? tokenAccountRent : 0n)
    );
    expect(after.wsol).toBe(before.wsol);
    expect(after.sol).toBe(
      before.sol +
        (buy ? -order.amountIn : quote.amountOut) -
        (costs.needed - costs.returned) +
        (order.sellsAll ? tokenAccountRent : 0n)
    );
  }

  /**
   * One trade as a member makes it, which must fill: quoted from the pool
   * as it stands, built with the quote's minimum and the referral account
   * a page would name, simulated, signed and sent. Then held against the
   * quote, and read back as the trades list reads it.
   */
  async function trade(
    trader: KeyPairSigner,
    token: Token,
    side: "buy" | "sell",
    amountIn: bigint,
    options: { referralAccount?: Address | null; sellsAll?: boolean } = {}
  ) {
    const before = await look(trader.address, token);
    const quote =
      side === "buy"
        ? quoteBuyOn(before.pool, amountIn)
        : quoteSellOn(before.pool, amountIn);
    if (!quote) throw new Error(`no quote for this ${side}`);
    const order: Order = {
      side,
      amountIn,
      minimumOut: minimumOut(quote.amountOut, DEFAULT_SLIPPAGE_BPS),
      referralAccount:
        options.referralAccount === undefined
          ? await referralAsThePage(token)
          : options.referralAccount,
      ...(options.sellsAll ? { sellsAll: true } : {}),
    };
    const prepared = await prepare(trader, token, order);
    const result = await land(prepared.transaction, { preflight: true });
    const after = await look(trader.address, token);
    expectFill(token, order, quote, before, after, result);
    const read = await tradesIn(result.signature, token.pool);
    expect(read).toHaveLength(1);
    return { order, quote, before, after, prepared, result, read: read![0] };
  }

  /** Notes a trade's compute units and size under `name`, for the report. */
  function note(
    name: string,
    made: { prepared: Prepared; result: Landed }
  ): void {
    measured.set(name, {
      computeUnits: made.result.computeUnits,
      bytes: made.prepared.bytes,
    });
    console.log(
      `[dlmm-e2e] ${name}: ${made.result.computeUnits} compute units, ${made.prepared.bytes} bytes, ${made.prepared.instructions} instructions, fee ${made.result.fee} lamports`
    );
  }

  /**
   * A trade whose simulation must fail, as a browser would find out before
   * anything is signed: the error the program gave.
   */
  async function simulationRefusal(
    trader: KeyPairSigner,
    token: Token,
    order: Order
  ) {
    const refused = await prepare(trader, token, order).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(TransactionSimulationError);
    return anchorError((refused as TransactionSimulationError).logs);
  }

  /**
   * Sends a trade that the program must refuse, and checks that it cost the
   * trader the network fee and changed nothing else: not their tokens, not
   * the pool, and no account of theirs is left behind.
   */
  async function expectRefusal(
    trader: KeyPairSigner,
    token: Token,
    transaction: Signed,
    expected: { name: string; code: number; swapIndex: number }
  ): Promise<Landed> {
    const before = await look(trader.address, token);
    const result = await land(transaction);
    const after = await look(trader.address, token);
    expect(instructionError(result.err)).toEqual({
      index: expected.swapIndex,
      code: expected.code,
    });
    expect(anchorError(result.logs)).toMatchObject({
      name: expected.name,
      code: expected.code,
    });
    expect(dlmmSwapEventsOf(result.instructions, token.pool)).toEqual([]);
    expect(result.fee).toBe(TRADE_FEE_LAMPORTS);
    expect(after).toEqual({
      ...before,
      sol: before.sol - TRADE_FEE_LAMPORTS,
    });
    return result;
  }

  /** `lamports` of wrapped SOL in `owner`'s own account for it, beside their token account of `mint`: both stay. */
  async function wrapFor(
    owner: KeyPairSigner,
    mint: Address,
    lamports: bigint
  ) {
    const { wsol } = await findTraderAccounts(owner.address, mint);
    await world.send(owner, [
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: owner,
        owner: owner.address,
        mint,
      }),
      await getCreateAssociatedTokenIdempotentInstructionAsync({
        payer: owner,
        owner: owner.address,
        mint: WSOL_MINT_ADDRESS,
      }),
      getTransferInstruction({ from: owner, to: wsol, lamports }),
      getSyncNativeInstruction({ account: wsol }),
    ]);
  }

  /** What `wallet` holds of the token, in base units. */
  async function holding(wallet: Address, token: Token): Promise<bigint> {
    const { tokens } = await findTraderAccounts(wallet, token.mint);
    return (await world.tokenAccount(tokens))?.amount ?? 0n;
  }

  /** Which tick array the pool's price is in. */
  const arrayOf = (pool: DlmmBenchPool) =>
    tickArrayIndexOf(pool.tickCurrent, pool.tickSpacing);

  test(
    "a first buy creates both of the trader's accounts and fills exactly as quoted: 0.001 SOL",
    async () => {
      // The pool is the token's own, as its launch left it, and the
      // referral account isn't there: the page names none.
      expect(await referralAsThePage(main)).toBeNull();
      const made = await trade(alice, main, "buy", SIZES[0]);
      // Neither account was there before; the token account is now, and
      // holds its rent. The wallet paid that rent, the fee and the buy.
      expect(made.before.tokens).toBeNull();
      expect(made.before.wsol).toBeNull();
      expect(made.order.referralAccount).toBeNull();
      const accounts = await findTraderAccounts(alice.address, main.mint);
      expect(await world.balance(accounts.tokens)).toBe(tokenAccountRent);
      expect(made.before.sol - made.after.sol).toBe(
        SIZES[0] + TRADE_FEE_LAMPORTS + tokenAccountRent
      );
      expect(made.quote.feeLamports).toBe((SIZES[0] * 15n) / 1_000n);
      note("a first buy", made);
      console.log(
        `[dlmm-e2e] a token account's rent: ${tokenAccountRent} lamports; a trade's network fee: ${made.result.fee} lamports`
      );
    },
    TIMEOUT_MS
  );

  test(
    "buys from 0.01 SOL to 100 SOL fill exactly as quoted, and cost the wallet the fee and nothing else",
    async () => {
      for (const size of SIZES.slice(1)) {
        const made = await trade(alice, main, "buy", size);
        expect(made.before.tokens).not.toBeNull();
        expect(made.before.sol - made.after.sol).toBe(
          size + TRADE_FEE_LAMPORTS
        );
        // 1.5% of what was paid, at the starting fee.
        expect(made.quote.feeNumerator).toBe(15_000_000n);
        expect(made.quote.feeLamports).toBe((size * 15n) / 1_000n);
        if (size === SOL) note("a later buy", made);
        console.log(
          `[dlmm-e2e] a buy for ${sol(size)} brought ${made.quote.amountOut} base units for a fee of ${made.quote.feeLamports} lamports (${made.result.computeUnits} compute units)`
        );
      }
    },
    TIMEOUT_MS
  );

  test(
    "a buy that crosses a fee step pays the fee of the price it started at, on all of it; the next trade pays the lower fee",
    async () => {
      const { pool } = await look(alice.address, main);
      const feeBefore = feeNumeratorOn(pool);
      // The schedule counts its steps from the floor's price, where a
      // token starts at 100.017 SOL of market cap at tick spacing 32: the
      // fee falls once the price's square root has risen by the step, in
      // basis points of the floor's. Nothing has crossed the first one yet.
      const step = BigInt(pool.fee.sqrtPriceStepBps);
      const firstStep =
        pool.floor.sqrtPrice + (pool.floor.sqrtPrice * step + 9_999n) / 10_000n;
      expect(feeBefore).toBe(pool.fee.cliffFeeNumerator);
      expect(pool.sqrtPrice < firstStep).toBe(true);
      // The smallest of 1, 2, 4, ... SOL that ends in the next step.
      let size = SOL;
      while (feeNumeratorOn(afterBuy(pool, size)) === feeBefore) size *= 2n;
      const crossing = await trade(alice, main, "buy", size);
      expect(crossing.quote.feeNumerator).toBe(feeBefore);
      expect(crossing.quote.feeLamports).toBe(
        (size * feeBefore + 999_999_999n) / 1_000_000_000n
      );
      expect(crossing.after.pool.sqrtPrice >= firstStep).toBe(true);
      const feeAfter = feeNumeratorOn(crossing.after.pool);
      expect(feeAfter).toBe(feeBefore - pool.fee.reductionFactor);

      const next = await trade(alice, main, "buy", SOL / 2n);
      expect(next.quote.feeNumerator).toBe(feeAfter);
      console.log(
        `[dlmm-e2e] a buy for ${sol(size)} crossed a fee step: it paid ${feeBefore} of 10^9 on all of it, the next buy ${feeAfter}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "sells that bring from 100 SOL down to 0.001 SOL fill exactly as quoted, and the SOL arrives in the wallet",
    async () => {
      for (const size of [...SIZES].reverse()) {
        const { pool } = await look(alice.address, main);
        const tokens = tokensFor(pool, size);
        const made = await trade(alice, main, "sell", tokens);
        // It brought what was aimed for, and one base unit less wouldn't have.
        expect(made.quote.amountOut >= size).toBe(true);
        expect((quoteSellOn(pool, tokens - 1n)?.amountOut ?? 0n) < size).toBe(
          true
        );
        expect(made.after.sol - made.before.sol).toBe(
          made.quote.amountOut - TRADE_FEE_LAMPORTS
        );
        // The first sale starts above the fee step the buys crossed and
        // pays that step's fee on all of it. It ends below the step: every
        // later sale pays the starting fee again.
        expect(made.quote.feeNumerator).toBe(
          size === SIZES.at(-1)
            ? pool.fee.cliffFeeNumerator - pool.fee.reductionFactor
            : pool.fee.cliffFeeNumerator
        );
        if (size === SOL) note("a sale", made);
        console.log(
          `[dlmm-e2e] a sale of ${tokens} base units brought ${sol(made.quote.amountOut)} after a fee of ${made.quote.feeLamports} lamports (${made.quote.feeNumerator} of 10^9; ${made.result.computeUnits} compute units)`
        );
      }
    },
    TIMEOUT_MS
  );

  test(
    "selling everything back closes the token account: its rent returns to the wallet, and nothing of the trader's is left on the chain",
    async () => {
      const before = await look(alice.address, main);
      expect(before.tokens! > 0n).toBe(true);
      // A sale told that it sells everything while one base unit stays
      // behind fails in the simulation: the Token program closes no
      // account that still holds tokens (its error 11). So a page that
      // gets this wrong signs nothing.
      const notQuiteAll = await prepare(alice, main, {
        side: "sell",
        amountIn: before.tokens! - 1n,
        minimumOut: 1n,
        referralAccount: null,
        sellsAll: true,
      }).catch((error: unknown) => error);
      expect(notQuiteAll).toBeInstanceOf(TransactionSimulationError);
      expect((notQuiteAll as TransactionSimulationError).logs.at(-1)).toBe(
        `Program ${TOKEN_PROGRAM_ADDRESS} failed: custom program error: 0xb`
      );

      const made = await trade(alice, main, "sell", before.tokens!, {
        sellsAll: true,
      });
      expect(made.after.tokens).toBeNull();
      expect(made.after.wsol).toBeNull();
      expect(made.after.sol - made.before.sol).toBe(
        made.quote.amountOut - TRADE_FEE_LAMPORTS + tokenAccountRent
      );
      note("a sale of everything", made);
    },
    TIMEOUT_MS
  );

  test(
    "a buy whose price moved against it by just under 2.5% since the quote still fills; one just over is refused, and costs the fee and nothing else",
    async () => {
      const amountIn = SOL;

      // The member is quoted, and signs. Before the trade lands, someone
      // else buys: the largest buy that still leaves the member the
      // minimum.
      const quoted = await look(alice.address, main);
      const quote = quoteBuyOn(quoted.pool, amountIn)!;
      const order: Order = {
        side: "buy",
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount: null,
      };
      const signed = await prepare(alice, main, order);
      const under = largest(
        10n * SOL,
        (ahead) =>
          quoteBuyOn(afterBuy(quoted.pool, ahead), amountIn)!.amountOut >=
          order.minimumOut
      );
      await trade(bob, main, "buy", under);

      const before = await look(alice.address, main);
      const moved = quoteBuyOn(before.pool, amountIn)!;
      const result = await land(signed.transaction, { preflight: true });
      const after = await look(alice.address, main);
      expectFill(main, order, moved, before, after, result);
      // Worse than quoted by at most 2.5%, and by no less than 2.4999%.
      expect(moved.amountOut >= order.minimumOut).toBe(true);
      expect(
        (quote.amountOut - moved.amountOut) * 1_000_000n >=
          quote.amountOut * 24_999n
      ).toBe(true);
      console.log(
        `[dlmm-e2e] quoted ${quote.amountOut} base units, minimum ${order.minimumOut}; after someone bought for ${sol(under)} first, the buy filled for ${moved.amountOut}`
      );

      // The same again, and this time the other buy is one lamport larger
      // than the member's minimum allows.
      const quotedAgain = await look(alice.address, main);
      const quoteAgain = quoteBuyOn(quotedAgain.pool, amountIn)!;
      const orderAgain: Order = {
        ...order,
        minimumOut: minimumOut(quoteAgain.amountOut),
      };
      const signedAgain = await prepare(alice, main, orderAgain);
      const over =
        largest(
          10n * SOL,
          (ahead) =>
            quoteBuyOn(afterBuy(quotedAgain.pool, ahead), amountIn)!
              .amountOut >= orderAgain.minimumOut
        ) + 1n;
      await trade(bob, main, "buy", over);
      const would = quoteBuyOn(
        (await look(alice.address, main)).pool,
        amountIn
      )!;
      expect(would.amountOut < orderAgain.minimumOut).toBe(true);
      expect(
        (quoteAgain.amountOut - would.amountOut) * 1_000_000n <=
          quoteAgain.amountOut * 25_001n
      ).toBe(true);
      // The swap is a buy's fifth instruction.
      const refused = await expectRefusal(
        alice,
        main,
        signedAgain.transaction,
        { ...EXCEEDED_SLIPPAGE, swapIndex: 4 }
      );
      console.log(
        `[dlmm-e2e] quoted ${quoteAgain.amountOut} base units, minimum ${orderAgain.minimumOut}; after someone bought for ${sol(over)} first, the buy would have brought ${would.amountOut}: refused with ${JSON.stringify(anchorError(refused.logs))}, ${JSON.stringify(instructionError(refused.err))}, for ${refused.fee} lamports`
      );
    },
    TIMEOUT_MS
  );

  test(
    "a sale whose price moved against it by just under 2.5% still fills; one just over is refused, and costs the fee and nothing else",
    async () => {
      // The member sells half of what the buy above brought, twice; the
      // other trader holds enough to move the price against each sale.
      await trade(bob, main, "buy", 5n * SOL);
      const held = (await look(alice.address, main)).tokens!;
      const amountIn = held / 2n;

      const quoted = await look(alice.address, main);
      const quote = quoteSellOn(quoted.pool, amountIn)!;
      const order: Order = {
        side: "sell",
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount: null,
      };
      const signed = await prepare(alice, main, order);
      const bobHolds = (await look(bob.address, main)).tokens!;
      const fillsAfter =
        (pool: DlmmBenchPool, least: bigint) => (ahead: bigint) =>
          (quoteSellOn(afterSale(pool, ahead), amountIn)?.amountOut ?? 0n) >=
          least;
      expect(fillsAfter(quoted.pool, order.minimumOut)(bobHolds)).toBe(false);
      const under = largest(
        bobHolds,
        fillsAfter(quoted.pool, order.minimumOut)
      );
      await trade(bob, main, "sell", under);

      const before = await look(alice.address, main);
      const moved = quoteSellOn(before.pool, amountIn)!;
      const result = await land(signed.transaction, { preflight: true });
      const after = await look(alice.address, main);
      expectFill(main, order, moved, before, after, result);
      expect(moved.amountOut >= order.minimumOut).toBe(true);
      expect(
        (quote.amountOut - moved.amountOut) * 1_000_000n >=
          quote.amountOut * 24_999n
      ).toBe(true);
      console.log(
        `[dlmm-e2e] quoted ${quote.amountOut} lamports, minimum ${order.minimumOut}; after someone sold ${under} base units first, the sale filled for ${moved.amountOut}`
      );

      const quotedAgain = await look(alice.address, main);
      const quoteAgain = quoteSellOn(quotedAgain.pool, amountIn)!;
      const orderAgain: Order = {
        ...order,
        minimumOut: minimumOut(quoteAgain.amountOut),
      };
      const signedAgain = await prepare(alice, main, orderAgain);
      const bobStillHolds = (await look(bob.address, main)).tokens!;
      expect(
        fillsAfter(quotedAgain.pool, orderAgain.minimumOut)(bobStillHolds)
      ).toBe(false);
      const over =
        largest(
          bobStillHolds,
          fillsAfter(quotedAgain.pool, orderAgain.minimumOut)
        ) + 1n;
      await trade(bob, main, "sell", over);
      const would = quoteSellOn(
        (await look(alice.address, main)).pool,
        amountIn
      )!;
      expect(would.amountOut < orderAgain.minimumOut).toBe(true);
      expect(
        (quoteAgain.amountOut - would.amountOut) * 1_000_000n <=
          quoteAgain.amountOut * 25_001n
      ).toBe(true);
      // The swap is a sale's fourth instruction, after its wrapped-SOL
      // account's three.
      const refused = await expectRefusal(
        alice,
        main,
        signedAgain.transaction,
        { ...EXCEEDED_SLIPPAGE, swapIndex: 3 }
      );
      console.log(
        `[dlmm-e2e] quoted ${quoteAgain.amountOut} lamports, minimum ${orderAgain.minimumOut}; after someone sold ${over} base units first, the sale would have brought ${would.amountOut}: refused with ${JSON.stringify(anchorError(refused.logs))}, ${JSON.stringify(instructionError(refused.err))}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "a sale that brings nothing has no quote and isn't built: sent without a minimum, the program takes the tokens and pays nothing",
    async () => {
      const erin = await world.wallet(SOL);
      const bought = await trade(erin, main, "buy", SOL / 100n);
      // One base unit is worth less than a lamport: there is no quote for
      // its sale, so a page offers none.
      const { pool } = bought.after;
      expect(quoteSellOn(pool, 1n)).toBeNull();
      // A trade without a minimum isn't built. With the least a trade can
      // name, one lamport, the program refuses it.
      const dust: Order = {
        side: "sell",
        amountIn: 1n,
        minimumOut: 0n,
        referralAccount: null,
      };
      const state = await stateOf(erin.address, main);
      await expect(
        getTradeInstructionsFor(state.venue, state.pool, {
          ...dust,
          trader: erin,
          wsol: ownWsol(),
        })
      ).rejects.toThrow(RangeError);
      expect(
        await simulationRefusal(erin, main, { ...dust, minimumOut: 1n })
      ).toEqual(EXCEEDED_SLIPPAGE);

      // The same swap with no minimum, built past the trade box's check:
      // DLMM Pro fills it. The base unit is gone into the pool, the price
      // moved, and nothing came back: the pool paid out no lamport, and the
      // wallet is down the fee.
      const input = { ...dust, trader: erin, wsol: ownWsol() };
      const before = await look(erin.address, main);
      const sent = await land(
        await prebuilt(
          erin,
          await wrapTradeSwap(
            main.mint,
            input,
            await getDlmmSwapInstruction(state.pool, {
              ...input,
              wsolAccount: await findTradeWsolAccount(
                erin.address,
                input.wsol.seed
              ),
            })
          )
        )
      );
      const after = await look(erin.address, main);
      expect(sent.err).toBeNull();
      expect(dlmmSwapEventsOf(sent.instructions, main.pool)).toMatchObject([
        { swapForY: true, amountIn: 1n, amountLeft: 0n, amountOut: 0n },
      ]);
      expect(after).toEqual({
        ...before,
        sol: before.sol - TRADE_FEE_LAMPORTS,
        tokens: before.tokens! - 1n,
        reserveTokens: before.reserveTokens + 1n,
        pool: after.pool,
      });
      expect(after.reserveSol).toBe(before.reserveSol);
      expect(after.pool.sqrtPrice < before.pool.sqrtPrice).toBe(true);
      console.log(
        `[dlmm-e2e] a sale of one base unit without a minimum: DLMM Pro took it and paid nothing; the price went from ${before.pool.sqrtPrice} to ${after.pool.sqrtPrice}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "a wallet that holds exactly what tradeCosts says can trade, and with one lamport less it can't",
    async () => {
      const amountIn = SOL / 100n;
      const first = tradeCosts({
        side: "buy",
        hasTokenAccount: false,
        tokenAccountRent,
      });
      expect(first).toEqual({
        needed: TRADE_FEE_LAMPORTS + 2n * tokenAccountRent,
        returned: tokenAccountRent,
      });

      // One lamport short: the simulation fails, and nothing is signed.
      const short = await world.wallet(amountIn + first.needed - 1n);
      const quote = quoteBuyOn(
        (await look(short.address, main)).pool,
        amountIn
      )!;
      const order: Order = {
        side: "buy",
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount: null,
      };
      const refused = await prepare(short, main, order).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(TransactionSimulationError);
      expect((refused as TransactionSimulationError).logs.join("\n")).toContain(
        "insufficient lamports"
      );

      // Exactly enough: the buy fills, and what is left in the wallet is
      // what came back, the wrapped-SOL account's rent.
      const exact = await world.wallet(amountIn + first.needed);
      const bought = await trade(exact, main, "buy", amountIn);
      expect(bought.after.sol).toBe(first.returned);

      // A sale needs the fee and, for as long as the trade runs, the
      // wrapped-SOL account's rent. This wallet holds exactly that now;
      // selling everything, it gets the token account's rent back too.
      const selling = tradeCosts({
        side: "sell",
        hasTokenAccount: true,
        tokenAccountRent,
      });
      expect(selling).toEqual({
        needed: TRADE_FEE_LAMPORTS + tokenAccountRent,
        returned: tokenAccountRent,
      });
      const everything: Order = {
        side: "sell",
        amountIn: bought.after.tokens!,
        minimumOut: 1n,
        referralAccount: null,
        sellsAll: true,
      };
      // Someone sends the wallet the fee, less a lamport: still short.
      await world.send(
        bob,
        getTransferInstruction({
          from: bob,
          to: exact.address,
          lamports: TRADE_FEE_LAMPORTS - 1n,
        })
      );
      expect(await world.balance(exact.address)).toBe(selling.needed - 1n);
      const stillShort = await prepare(exact, main, everything).catch(
        (error: unknown) => error
      );
      expect(stillShort).toBeInstanceOf(TransactionSimulationError);
      expect(
        (stillShort as TransactionSimulationError).logs.join("\n")
      ).toContain("insufficient lamports");
      // And the last lamport.
      await world.send(
        bob,
        getTransferInstruction({ from: bob, to: exact.address, lamports: 1n })
      );
      expect(await world.balance(exact.address)).toBe(selling.needed);
      const sold = await trade(exact, main, "sell", everything.amountIn, {
        sellsAll: true,
      });
      expect(sold.after.sol).toBe(
        selling.returned + sold.quote.amountOut + tokenAccountRent
      );
    },
    TIMEOUT_MS
  );

  test(
    "the member's own wrapped-SOL account is left alone, a close authority someone else set on it included: every trade has an account of its own (the second review's H-04)",
    async () => {
      const carol = await world.wallet(10n * SOL);
      const wrapped = SOL / 4n;
      await wrapFor(carol, main.mint, wrapped);
      // What a copied session can do: hand the account's close authority
      // to someone else. Only they can take it back; before, every trade
      // ended by closing this account, and failed.
      const { wsol } = await findTraderAccounts(carol.address, main.mint);
      await world.send(carol, [
        getSetAuthorityInstruction({
          owned: wsol,
          owner: carol,
          authorityType: AuthorityType.CloseAccount,
          newAuthority: bob.address,
        }),
      ]);
      const before = await look(carol.address, main);
      expect(before.wsol).toBe(tokenAccountRent + wrapped);
      expect(before.tokens).toBe(0n);
      // The token account is there: the trade lends its own account the
      // rent, which comes back.
      expect(
        tradeCosts({ side: "buy", hasTokenAccount: true, tokenAccountRent })
      ).toEqual({
        needed: TRADE_FEE_LAMPORTS + tokenAccountRent,
        returned: tokenAccountRent,
      });
      const bought = await trade(carol, main, "buy", SOL / 10n);
      expect(bought.after.wsol).toBe(before.wsol);
      expect(bought.after.sol).toBe(
        before.sol - SOL / 10n - TRADE_FEE_LAMPORTS
      );
      const sold = await trade(carol, main, "sell", bought.after.tokens! / 2n);
      expect(sold.after.wsol).toBe(before.wsol);
    },
    TIMEOUT_MS
  );

  test(
    "a buy into an account it doesn't open revokes it first: the chain refuses the whole trade where another wallet holds that account, whatever a listing said, and where the wallet holds it, a delegate on it is taken back before the tokens arrive (the follow-up round's 05-3)",
    async () => {
      const frank = await world.wallet(10n * SOL);
      const gina = await world.wallet(10n * SOL);
      // Gina holds an account of the mint: her associated one, after a buy.
      await trade(gina, main, "buy", SOL / 100n);
      const { tokens: ginas } = await findTraderAccounts(
        gina.address,
        main.mint
      );
      const ginasBefore = await world.tokenAccount(ginas);
      expect(ginasBefore?.owner).toBe(gina.address);
      const buy = async (
        buyInto: NonNullable<TradeInput["buyInto"]>
      ): Promise<Landed> => {
        const state = await stateOf(frank.address, main);
        return land(
          await prebuilt(
            frank,
            await getTradeInstructionsFor(state.venue, state.pool, {
              trader: frank,
              side: "buy",
              amountIn: SOL / 100n,
              minimumOut: 1n,
              referralAccount: null,
              wsol: ownWsol(),
              buyInto,
            })
          )
        );
      };

      // A buy named into Gina's account, as a lying listing would have
      // it: the Token program takes Frank's Revoke of it only from the
      // account's holder (OwnerMismatch, its error 4), so nothing of the
      // trade happens, and Frank pays the fee alone.
      const frankBefore = await look(frank.address, main);
      const refused = await buy({ account: ginas, open: null });
      expect(instructionError(refused.err)?.code).toBe(4);
      expect(await world.tokenAccount(ginas)).toEqual(ginasBefore);
      expect((await look(frank.address, main)).sol).toBe(
        frankBefore.sol - refused.fee
      );

      // Frank's receive address, opened by the buy where it is empty.
      const receive = await findReceiveAccount(frank.address, main.mint);
      const opened = await buy({
        account: receive,
        open: { seed: receiveSeedOf(main.mint) },
      });
      expect(opened.err).toBeNull();
      const first = await world.tokenAccount(receive);
      expect(first?.owner).toBe(frank.address);
      expect((first?.amount ?? 0n) > 0n).toBe(true);

      // A delegate on it, as a copied session could set one: the next buy
      // into it takes the delegate back before the tokens arrive.
      await world.send(frank, [
        getApproveInstruction({
          source: receive,
          delegate: gina.address,
          owner: frank,
          amount: first?.amount ?? 0n,
        }),
      ]);
      // A token account's delegate is an option at byte 72: 1 where it is set.
      const delegateSet = async () => (await world.account(receive))?.data[72];
      expect(await delegateSet()).toBe(1);
      const again = await buy({ account: receive, open: null });
      expect(again.err).toBeNull();
      expect(await delegateSet()).toBe(0);
      const second = await world.tokenAccount(receive);
      expect(second?.owner).toBe(frank.address);
      expect((second?.amount ?? 0n) > (first?.amount ?? 0n)).toBe(true);
      console.log(
        `[dlmm-e2e] a buy into another wallet's account failed at its Revoke with ${JSON.stringify(instructionError(refused.err))}; into the member's own, it landed and took a delegate back`
      );
    },
    TIMEOUT_MS
  );

  test(
    "what tradeCosts leaves out is the wallet's own rent minimum: a fee that would cut into it stops the trade before any program runs; above it, the rent a trade lends its own wrapped-SOL account decides",
    async () => {
      // A wallet with tokens to sell: a sale of them needs the fee, and for
      // as long as it runs, the rent of its own wrapped-SOL account.
      const dave = await world.wallet(10n * SOL);
      const bought = await trade(dave, main, "buy", SOL / 10n);
      expect(
        tradeCosts({ side: "sell", hasTokenAccount: true, tokenAccountRent })
      ).toEqual({
        needed: TRADE_FEE_LAMPORTS + tokenAccountRent,
        returned: tokenAccountRent,
      });
      const everything: Order = {
        side: "sell",
        amountIn: bought.after.tokens!,
        minimumOut: 1n,
        referralAccount: null,
        sellsAll: true,
      };

      // Solana takes a fee only from a wallet that keeps its rent minimum
      // afterwards, or nothing at all. One lamport short of the minimum
      // and the fee, the sale fails in the simulation before any program
      // runs, with no program's logs.
      await world.holding(
        dave.address,
        walletMinimum + TRADE_FEE_LAMPORTS - 1n
      );
      const refused = await prepare(dave, main, everything).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(TransactionSimulationError);
      expect((refused as TransactionSimulationError).message).toContain(
        "insufficient funds for rent"
      );
      expect((refused as TransactionSimulationError).logs).toEqual([]);

      // A token account's rent is more than a wallet's minimum, so what the
      // sale needs besides the fee, its own wrapped-SOL account's rent, is
      // what decides: a lamport short of it, the System Program's transfer
      // refuses it.
      expect(tokenAccountRent > walletMinimum).toBe(true);
      await world.holding(
        dave.address,
        TRADE_FEE_LAMPORTS + tokenAccountRent - 1n
      );
      const short = await prepare(dave, main, everything).catch(
        (error: unknown) => error
      );
      expect(short).toBeInstanceOf(TransactionSimulationError);
      expect((short as TransactionSimulationError).logs.join("\n")).toContain(
        "insufficient lamports"
      );

      // With that lamport it fills, and the wallet gets the sale's SOL and
      // both accounts' rent: the one the trade lent its own account, and
      // the token account's.
      await world.holding(dave.address, TRADE_FEE_LAMPORTS + tokenAccountRent);
      const sold = await trade(dave, main, "sell", everything.amountIn, {
        sellsAll: true,
      });
      expect(sold.after.sol).toBe(sold.quote.amountOut + 2n * tokenAccountRent);
      console.log(
        `[dlmm-e2e] a wallet's own rent minimum is ${walletMinimum} lamports: with ${walletMinimum + TRADE_FEE_LAMPORTS - 1n} lamports a sale fails with "${(refused as TransactionSimulationError).message}"; it needs ${TRADE_FEE_LAMPORTS + tokenAccountRent}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "a trade that names a referral account which doesn't exist fails, in the simulation and on the chain",
    async () => {
      // The treasury's wrapped-SOL account isn't there, so a page names
      // none: every trade above went without.
      expect(await world.account(referral)).toBeNull();
      expect(await referralAsThePage(main)).toBeNull();
      const amountIn = 2n * SOL;
      const quote = quoteBuyOn(
        (await look(alice.address, main)).pool,
        amountIn
      )!;
      const order: Order = {
        side: "buy",
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount: referral,
      };
      // A browser finds out in the simulation and signs nothing. Sent
      // anyway, the trade costs the fee and changes nothing else. The swap
      // is a buy's fifth instruction.
      const simulated = await simulationRefusal(alice, main, order);
      expect(simulated).toEqual(ACCOUNT_NOT_INITIALIZED);
      const refused = await expectRefusal(
        alice,
        main,
        (await prepare(alice, main, order, UNMEASURED_LIMITS)).transaction,
        { ...ACCOUNT_NOT_INITIALIZED, swapIndex: 4 }
      );
      // A sale that names it fails the same way.
      const held = (await look(alice.address, main)).tokens!;
      expect(
        await simulationRefusal(alice, main, {
          side: "sell",
          amountIn: held / 2n,
          minimumOut: 1n,
          referralAccount: referral,
        })
      ).toEqual(ACCOUNT_NOT_INITIALIZED);
      console.log(
        `[dlmm-e2e] a trade naming a referral account that doesn't exist: the simulation fails with ${JSON.stringify(simulated)}; sent anyway, it fails with ${JSON.stringify(instructionError(refused.err))} and costs ${refused.fee} lamports`
      );
    },
    TIMEOUT_MS
  );

  test(
    "the referral account receives a fifth of Meteora's tenth of each fee, and the trader's fill is exactly what it is without it; a trade that names none still fills",
    async () => {
      // Anyone may create the account (scripts/create-referral-account.ts).
      await world.send(
        bob,
        await getCreateAssociatedTokenIdempotentInstructionAsync({
          payer: bob,
          owner: treasury,
          mint: WSOL_MINT_ADDRESS,
          tokenProgram: TOKEN_PROGRAM_ADDRESS,
        })
      );
      expect(await referralAsThePage(main)).toBe(referral);
      expect((await look(alice.address, main)).referral).toBe(0n);

      // The same buy, on the same pool, with the account and without it,
      // each as the node simulates it: the trader receives the same, pays
      // the same fee and leaves the same price, and the position earns the
      // same. Only Meteora's tenth is divided differently.
      const amountIn = 2n * SOL;
      const quote = quoteBuyOn(
        (await look(alice.address, main)).pool,
        amountIn
      )!;
      const order: Order = {
        side: "buy",
        amountIn,
        minimumOut: minimumOut(quote.amountOut),
        referralAccount: referral,
      };
      const named = await simulatedSwap(
        await prepare(alice, main, order),
        main.pool
      );
      const unnamed = await simulatedSwap(
        await prepare(alice, main, { ...order, referralAccount: null }),
        main.pool
      );
      const meteora = quote.feeLamports / 10n;
      expect(unnamed).toMatchObject({
        swapForY: false,
        amountIn,
        amountOut: quote.amountOut,
        postSqrtPrice: quote.nextSqrtPrice,
        mmFee: quote.feeLamports - meteora,
        protocolFee: meteora,
        hostFee: 0n,
      });
      expect(named).toEqual({
        ...unnamed,
        protocolFee: meteora - meteora / 5n,
        hostFee: meteora / 5n,
      });

      // The buy itself, as a page sends it now: it names the account, fills
      // exactly as quoted, and the account has its share.
      const bought = await trade(alice, main, "buy", amountIn);
      expect(bought.order).toEqual(order);
      expect(bought.quote).toEqual(quote);
      expect(dlmmSwapEventsOf(bought.result.instructions, main.pool)).toEqual([
        named,
      ]);
      expect(bought.after.referral).toBe(meteora / 5n);
      console.log(
        `[dlmm-e2e] the referral share of a buy for ${sol(amountIn)}: the fee was ${quote.feeLamports} lamports, Meteora's tenth ${meteora}; the referral account received ${named.hostFee} of it and Meteora kept ${named.protocolFee}; the position earned ${named.mmFee}. Without the account: Meteora ${unnamed.protocolFee}, the position ${unnamed.mmFee}, the trader ${unnamed.amountOut} base units either way`
      );

      // A sale pays the share too, in wrapped SOL as well.
      const sold = await trade(alice, main, "sell", bought.quote.amountOut);
      const [saleEvent] = dlmmSwapEventsOf(sold.result.instructions, main.pool);
      expect(saleEvent.hostFee).toBe(sold.quote.feeLamports / 10n / 5n);
      expect(saleEvent.hostFee > 0n).toBe(true);
      expect(sold.after.referral).toBe(
        bought.after.referral! + saleEvent.hostFee
      );

      // A trade that names none still fills, for the same: the whole
      // tenth stays with Meteora, and the account receives nothing.
      const plain = await trade(alice, main, "buy", amountIn, {
        referralAccount: null,
      });
      expect(
        dlmmSwapEventsOf(plain.result.instructions, main.pool)[0]
      ).toMatchObject({
        hostFee: 0n,
        protocolFee: plain.quote.feeLamports / 10n,
      });
      expect(plain.after.referral).toBe(sold.after.referral);
    },
    TIMEOUT_MS
  );

  test(
    "the token's own owner can trade it like anyone: the program fills their buy and their sale",
    async () => {
      const owner = world.signerOf(main.owner);
      expect((await world.tokenState(main.owner)).owner).toBe(owner.address);
      // The chain says whose token it is, and the page's rule goes by that
      // (app/lib/trade/refusal.ts). DLMM Pro knows no such rule.
      expect((await stateOf(owner.address, main)).member?.ownsToken).toBe(true);
      expect((await stateOf(alice.address, main)).member?.ownsToken).toBe(
        false
      );
      await world.airdrop(owner.address);
      const bought = await trade(owner, main, "buy", SOL / 2n);
      expect(bought.after.tokens).toBe(bought.quote.amountOut);
      const sold = await trade(owner, main, "sell", bought.quote.amountOut, {
        sellsAll: true,
      });
      expect(sold.after.tokens).toBeNull();
      console.log(
        `[dlmm-e2e] the token's owner bought ${bought.quote.amountOut} base units of their own token for ${sol(SOL / 2n)} and sold them for ${sol(sold.quote.amountOut)}: the program fills both`
      );
    },
    TIMEOUT_MS
  );

  test(
    "buys and sales of several sizes fill exactly as quoted, also across the boundary between the floor's tick array and the next, both ways; the trades list reads back what was sent",
    async () => {
      const token = await launchedToken("fills", [SOL]);
      const trader = await world.trader(40n);
      let crossedUp = false;
      for (const amountIn of [SOL / 1_000n, SOL / 10n, SOL, 5n * SOL]) {
        const { quote, read, before, after } = await trade(
          trader,
          token,
          "buy",
          amountIn
        );
        expect(read.side).toBe("buy");
        expect(read.lamports).toBe(amountIn);
        expect(read.tokens).toBe(quote.amountOut);
        expect(read.sqrtPriceAfter).toBe(quote.nextSqrtPrice);
        expect(read.trader).toBe(trader.address);
        if (
          arrayOf(before.pool) === before.pool.floor.tickArrayIndex &&
          arrayOf(after.pool) > arrayOf(before.pool)
        )
          crossedUp = true;
      }
      expect(crossedUp).toBe(true);
      // No wrapped-SOL account is left behind.
      const { wsol } = await findTraderAccounts(trader.address, token.mint);
      expect(await world.account(wsol)).toBeNull();

      let crossedDown = false;
      const held = await holding(trader.address, token);
      for (const share of [2n, 3n]) {
        const { quote, read, before, after } = await trade(
          trader,
          token,
          "sell",
          (await holding(trader.address, token)) / share
        );
        expect(read.side).toBe("sell");
        expect(read.lamports).toBe(quote.amountOut);
        expect(read.sqrtPriceAfter).toBe(quote.nextSqrtPrice);
        if (
          arrayOf(before.pool) > before.pool.floor.tickArrayIndex &&
          arrayOf(after.pool) === after.pool.floor.tickArrayIndex
        )
          crossedDown = true;
      }
      // A small sale (one base unit brings less than a lamport, which the
      // box doesn't quote), then everything that is left: the token account
      // closes with a sale of everything.
      await trade(trader, token, "sell", 10_000_000n);
      const rest = await holding(trader.address, token);
      const { read: last, before } = await trade(trader, token, "sell", rest, {
        sellsAll: true,
      });
      expect(last.tokens).toBe(rest);
      if (arrayOf(before.pool) > before.pool.floor.tickArrayIndex)
        crossedDown = true;
      expect(crossedDown).toBe(true);
      const { tokens } = await findTraderAccounts(trader.address, token.mint);
      expect(await world.account(tokens)).toBeNull();
      expect(held).toBeGreaterThan(0n);
    },
    TIMEOUT_MS
  );

  test(
    "the race that settles which tick arrays a buy names: built above the boundary, it lands after another member's sale has taken the price back below; one built on the SDK's rule (the top's array alone) is refused",
    async () => {
      const token = await launchedToken("race", [SOL]);
      const mover = await world.trader(40n);
      // Buys until the price is above the floor's tick array.
      for (let step = 0; step < 10; step += 1) {
        if (
          arrayOf((await stateOf(mover.address, token)).pool) >
          (await stateOf(mover.address, token)).pool.floor.tickArrayIndex
        )
          break;
        await trade(mover, token, "buy", 2n * SOL);
      }
      const above = (await stateOf(mover.address, token)).pool;
      expect(arrayOf(above)).toBeGreaterThan(above.floor.tickArrayIndex);

      // Two buyers build their buys on the pool as it stands now.
      const pageBuyer = await world.trader(2n);
      const sdkBuyer = await world.trader(2n);
      const amountIn = SOL / 100n;
      const page = await stateOf(pageBuyer.address, token);
      const pageBuy = await prebuilt(
        pageBuyer,
        await getTradeInstructionsFor(page.venue, page.pool, {
          trader: pageBuyer,
          side: "buy",
          amountIn,
          minimumOut: 1n,
          referralAccount: null,
          wsol: ownWsol(),
        })
      );
      const sdkPool = (await stateOf(sdkBuyer.address, token)).pool;
      expect(swapTickArraysOf(sdkPool, "buy")).toEqual([
        sdkPool.top.tickArrayIndex,
      ]);
      const sdkWsol = ownWsol();
      const sdkBuy = await prebuilt(
        sdkBuyer,
        await wrapTradeSwap(
          token.mint,
          {
            trader: sdkBuyer,
            side: "buy",
            amountIn,
            minimumOut: 1n,
            referralAccount: null,
            wsol: sdkWsol,
          },
          await getDlmmSwapInstruction(sdkPool, {
            trader: sdkBuyer,
            side: "buy",
            amountIn,
            minimumOut: 1n,
            referralAccount: null,
            wsolAccount: await findTradeWsolAccount(
              sdkBuyer.address,
              sdkWsol.seed
            ),
          })
        )
      );

      // Another member's sale lands first: the price is back in the floor's array.
      await trade(mover, token, "sell", await holding(mover.address, token), {
        sellsAll: true,
      });
      const below = (await stateOf(mover.address, token)).pool;
      expect(arrayOf(below)).toBe(below.floor.tickArrayIndex);

      const pageLanded = await land(pageBuy);
      expect(pageLanded.err).toBeNull();
      const quote = quoteBuyOn(below, amountIn)!;
      const read = await tradesIn(pageLanded.signature, token.pool);
      expect(read![0].tokens).toBe(quote.amountOut);

      const sdkLanded = await land(sdkBuy);
      expect(sdkLanded.err).not.toBeNull();
      console.log(
        `[dlmm-e2e] the race: the page's buy (floor's and top's tick arrays) landed below the boundary; the SDK's rule (top's alone) was refused with ${JSON.stringify(sdkLanded.err, (_, value) => (typeof value === "bigint" ? Number(value) : value))}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "a buy whose price moved more than its slippage before it landed is refused on the chain, and the box says so in its own words",
    async () => {
      const token = await launchedToken("slippage", [SOL]);
      const buyer = await world.trader(2n);
      const mover = await world.trader(40n);
      const state = await stateOf(buyer.address, token);
      const amountIn = SOL / 10n;
      const quote = quoteBuyOn(state.pool, amountIn)!;
      const pending = await prebuilt(
        buyer,
        await getTradeInstructionsFor(state.venue, state.pool, {
          trader: buyer,
          side: "buy",
          amountIn,
          minimumOut: minimumOut(quote.amountOut, DEFAULT_SLIPPAGE_BPS),
          referralAccount: null,
          wsol: ownWsol(),
        })
      );
      // Someone else's buy moves the price far more than 2.5% first.
      await trade(mover, token, "buy", 10n * SOL);
      const refused = await land(pending);
      const code = instructionError(refused.err)?.code ?? null;
      expect(code).toBe(EXCEEDED_SLIPPAGE.code);
      expect(
        tradeErrorMessageOn(
          new TradeSendError("failed", code, refused.signature)
        )
      ).toBe(
        "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through. Only the network fee was paid."
      );
    },
    TIMEOUT_MS
  );

  test(
    "a trade made by the page's own code still fills when someone else's buy lands between its simulation and its landing: its limits leave room for a pool that has moved",
    async () => {
      const token = await launchedToken("page", [SOL]);
      const member = await world.trader(2n);
      const other = await world.trader(5n);
      // What the member sees and presses: a buy for 0.005 SOL, for at
      // least 2.5% less than the quote on their screen.
      const seen = await look(member.address, token);
      const amountIn = SOL / 200n;
      const seenQuote = quoteBuyOn(seen.pool, amountIn)!;
      const order = {
        side: "buy" as const,
        amountIn,
        minimumOut: minimumOut(seenQuote.amountOut, DEFAULT_SLIPPAGE_BPS),
      };

      /** What happened while the wallet was asked to sign. */
      let between:
        | Promise<{
            limits: { computeUnits?: number; loadedData?: number };
            simulated: { computeUnits: bigint; loadedData: number | null };
            before: Look;
          }>
        | undefined;
      const outcome = await makeTrade(
        {
          reader: createTradeChainReader(RPC!),
          network: createTradeNetwork(RPC!),
          // The member's wallet, as Turnkey signs for it. Before it signs,
          // someone else's buy lands: the pool the trade was simulated on
          // is no longer the pool it will run on.
          sign: async (address, bytes) => {
            const transaction = getTransactionDecoder().decode(bytes);
            between = (async () => {
              expect(address).toBe(member.address);
              const message = decompileTransactionMessage(
                getCompiledTransactionMessageDecoder().decode(
                  transaction.messageBytes
                )
              );
              // What this very transaction uses on the pool as it stands:
              // what the page's own simulation measured.
              const { value } = await world.rpc
                .simulateTransaction(
                  getBase64Decoder().decode(
                    bytes
                  ) as Base64EncodedWireTransaction,
                  {
                    commitment: "confirmed",
                    encoding: "base64",
                    sigVerify: false,
                  }
                )
                .send();
              expect(value.err).toBeNull();
              await trade(other, token, "buy", SOL / 10n);
              return {
                limits: {
                  computeUnits: getTransactionMessageComputeUnitLimit(message),
                  loadedData:
                    getTransactionMessageLoadedAccountsDataSizeLimit(message),
                },
                simulated: {
                  computeUnits: BigInt(value.unitsConsumed ?? 0n),
                  loadedData: value.loadedAccountsDataSize ?? null,
                },
                before: await look(member.address, token),
              };
            })();
            await between;
            const signed = await signBytes(
              member.keyPair.privateKey,
              new Uint8Array(transaction.messageBytes)
            );
            return new Uint8Array(
              getTransactionEncoder().encode({
                ...transaction,
                signatures: {
                  ...transaction.signatures,
                  [member.address]: signed,
                },
              })
            );
          },
        },
        {
          programId: BENCH_PROGRAM_ADDRESS,
          number: token.number,
          token: { mint: token.mint, pool: token.pool },
          wallet: member.address,
          treasury,
          rents: { tokenAccount: tokenAccountRent, wallet: walletMinimum },
          ownToken: false,
          order,
          words: { atLeast: sol, atMost: sol },
        }
      ).then(
        (signature) => ({ signature }),
        (error: unknown) => ({ error })
      );
      // What went wrong in between, if anything did, is the test's own
      // failure, not a trade that "wasn't signed".
      if (!between) throw new Error("the trade never reached the wallet");
      const { limits, simulated, before } = await between;
      if (!("signature" in outcome)) throw outcome.error;

      // The limits the page set: what the simulation used, with the
      // headroom Bench's other transactions take.
      expect(limits.computeUnits).toBe(
        computeUnitBudget(Number(simulated.computeUnits))
      );
      if (simulated.loadedData !== null)
        expect(limits.loadedData).toBe(loadedDataBudget(simulated.loadedData));

      // It landed behind the other buy and filled: exactly as the pool
      // quoted when it ran, for the minimum the member saw.
      const result = await landed(outcome.signature);
      const after = await look(member.address, token);
      expect(before.pool.sqrtPrice > seen.pool.sqrtPrice).toBe(true);
      const quote = quoteBuyOn(before.pool, amountIn)!;
      expect(quote.amountOut < seenQuote.amountOut).toBe(true);
      expectFill(
        token,
        { ...order, referralAccount: await referralAsThePage(token) },
        quote,
        before,
        after,
        result
      );
      const read = await tradesIn(outcome.signature, token.pool);
      expect(read![0].tokens).toBe(quote.amountOut);
      expect(result.computeUnits <= BigInt(limits.computeUnits!)).toBe(true);
      console.log(
        `[dlmm-e2e] a buy through the page's own code: simulated at ${simulated.computeUnits} compute units, sent with a limit of ${limits.computeUnits}, and used ${result.computeUnits} behind someone else's buy`
      );
    },
    TIMEOUT_MS
  );

  test(
    "every trade was a version 1 transaction that cost its trader 5,000 lamports, filled or refused",
    async () => {
      expect(landedTrades.length).toBeGreaterThan(40);
      for (const made of landedTrades) {
        expect(made.version).toBe(1);
        expect(made.fee).toBe(TRADE_FEE_LAMPORTS);
      }
      // The buy and the sale just past their slippage, the buy naming a
      // referral account that isn't there, the buy built on the SDK's rule,
      // the buy far past its slippage, and the buy into another wallet's
      // account, refused at its Revoke (05-3).
      const failed = landedTrades.filter((made) => made.err !== null);
      expect(failed).toHaveLength(6);
      expect([...measured.keys()].sort()).toEqual([
        "a first buy",
        "a later buy",
        "a sale",
        "a sale of everything",
      ]);
      console.log(
        `[dlmm-e2e] ${landedTrades.length} trades landed, ${failed.length} of them refused by the program; ${[
          ...measured,
        ]
          .map(
            ([name, { computeUnits, bytes }]) =>
              `${name}: ${computeUnits} compute units, ${bytes} bytes`
          )
          .join("; ")}`
      );
      // The compiler is kit's, as the page's: nothing here signs another way.
      expect(compileTransaction).toBeDefined();
    },
    TIMEOUT_MS
  );
});
