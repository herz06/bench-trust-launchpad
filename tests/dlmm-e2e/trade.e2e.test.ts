/**
 * Trading a token on Meteora DLMM Pro, end to end on the DLMM Pro surfnet
 * (helpers.ts), through the trade box's own code: the state it reads
 * (app/lib/trade/chain.ts), its quotes and refusals (app/lib/amm/trade.ts,
 * app/lib/trade/plan.ts), the instructions it builds
 * (app/lib/amm/trade-instructions.ts), and the trades list's reader
 * (app/lib/chain/pool-swaps.ts).
 *
 * - Buys and sales of several sizes fill exactly as quoted, also across the
 *   boundary between the floor's tick array and the next, both ways; the
 *   trades list reads back what was sent.
 * - The race that settles which tick arrays a buy names: a buy built while
 *   the price is above that boundary lands after another member's sale has
 *   taken the price back below it; one built on Meteora's SDK's rule (the
 *   top's array alone) is refused.
 * - A buy whose price moved more than its slippage before it landed is
 *   refused, in the box's words.
 * - A trade made the page's way still fills when someone else's buy lands
 *   while the member signs.
 * - Every trade a version 1 transaction.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/trade.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Signature,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "@/app/generated/bench";
import { tradeErrorMessageOn } from "@/app/lib/amm/trade-errors";
import { getTradeInstructionsFor } from "@/app/lib/amm/trade-instructions";
import { quoteBuyOn, quoteSellOn } from "@/app/lib/amm/trade";
import type { TokenVenue } from "@/app/lib/amm/venue";
import { tradesOf } from "@/app/lib/chain/pool-swaps";
import {
  toWatchTransaction,
  type RpcTransaction,
} from "@/app/lib/chain/transactions";
import { swapTickArraysOf, type DlmmBenchPool } from "@/app/lib/dlmm/pool";
import { getDlmmSwapInstruction } from "@/app/lib/dlmm/swap";
import { tickArrayIndexOf } from "@/app/lib/dlmm/ticks";
import { createTradeChainReader, loadTradeState } from "@/app/lib/trade/chain";
import { makeTrade } from "@/app/lib/trade/client";
import { TradeSendError } from "@/app/lib/trade/send";
import { createTradeNetwork } from "@/app/lib/trade/send";
import {
  findTraderAccounts,
  wrapTradeSwap,
} from "@/app/lib/trade/instructions";
import { DEFAULT_SLIPPAGE_BPS, minimumOut } from "@/app/lib/trade/quote";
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

/** DLMM Pro's errors a trade can meet (anchor/idls/dlmm_pro.json). */
const EXCEEDED_SLIPPAGE = 6019;

describe.skipIf(!RPC)("a token on DLMM Pro: trades", () => {
  /** Every trade that landed or was refused on the chain, to check their version and fee. */
  const traded: Signature[] = [];
  let walletMinimum = 0n;
  let tokenAccountRent = 0n;

  beforeAll(async () => {
    await world.prepare();
    walletMinimum = await world.rpc
      .getMinimumBalanceForRentExemption(0n)
      .send();
    tokenAccountRent = await world.rpc
      .getMinimumBalanceForRentExemption(165n)
      .send();
  }, TIMEOUT_MS);

  /** A launched token's number, mint and pool, as the trade box is handed them. */
  async function launchedToken(label: string, deposits: readonly bigint[]) {
    const token = await world.launched(label, deposits);
    const { number } = await world.tokenState(token.owner);
    const { record } = await world.dlmmPool(token.mint);
    return { ...token, number, pool: record.pool };
  }
  type Token = Awaited<ReturnType<typeof launchedToken>>;

  /** The trade box's state for `trader` on `token`, as the page reads it. */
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
      treasury: null,
    });
    if (!state) throw new Error("the trade box reads no state");
    expect(state.venue.amm).toBe("dlmm");
    return state as typeof state & { venue: TokenVenue; pool: DlmmBenchPool };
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
      {
        computeUnitLimit: 400_000,
        loadedAccountsDataSizeLimit: 8 * 1024 * 1024,
      },
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(signer, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions([...instructions], m)
      )
    );
    return await signTransactionMessageWithSigners(message);
  }

  /** Sends a prebuilt transaction without the node's own simulation, and says how it ended. */
  async function land(
    transaction: Awaited<ReturnType<typeof prebuilt>>
  ): Promise<{ signature: Signature; err: unknown }> {
    const signature = getSignatureFromTransaction(transaction);
    await world.rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: "base64",
        skipPreflight: true,
      })
      .send();
    for (let attempt = 0; attempt < 120; attempt += 1) {
      const {
        value: [status],
      } = await world.rpc.getSignatureStatuses([signature]).send();
      if (
        status?.confirmationStatus === "confirmed" ||
        status?.confirmationStatus === "finalized"
      ) {
        traded.push(signature);
        return { signature, err: status.err };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${signature} wasn't confirmed`);
  }

  /** The number of the program error a landed transaction failed with. */
  const customError = (err: unknown): number | null => {
    const failure = (err as { InstructionError?: [unknown, unknown] })
      ?.InstructionError?.[1];
    const custom = (failure as { Custom?: number | bigint } | undefined)
      ?.Custom;
    return custom === undefined ? null : Number(custom);
  };

  /** A landed transaction's trades on `pool`, as the trades list reads them. */
  async function tradesIn(signature: Signature, pool: Address) {
    const found = await world.rpc
      .getTransaction(signature, {
        commitment: "confirmed",
        encoding: "json",
        maxSupportedTransactionVersion: 1,
      } as never)
      .send();
    if (!found) throw new Error("the transaction isn't served");
    return tradesOf(
      toWatchTransaction(signature, found as unknown as RpcTransaction),
      pool
    );
  }

  /** One trade the box's way: its quote on the state now, its instructions, landed. Returns the quote and the trade read back. */
  async function trade(
    trader: KeyPairSigner,
    token: Token,
    side: "buy" | "sell",
    amountIn: bigint,
    options: { sellsAll?: boolean } = {}
  ) {
    const state = await stateOf(trader.address, token);
    const quote =
      side === "buy"
        ? quoteBuyOn(state.pool, amountIn)
        : quoteSellOn(state.pool, amountIn);
    if (!quote) throw new Error(`no quote for this ${side}`);
    const instructions = await getTradeInstructionsFor(
      state.venue,
      state.pool,
      {
        trader,
        side,
        amountIn,
        minimumOut: minimumOut(quote.amountOut, DEFAULT_SLIPPAGE_BPS),
        referralAccount: state.referralAccount ?? null,
        ...(options.sellsAll ? { sellsAll: true } : {}),
      }
    );
    const landed = await land(await prebuilt(trader, instructions));
    expect(landed.err).toBeNull();
    const read = await tradesIn(landed.signature, token.pool);
    expect(read).toHaveLength(1);
    return {
      quote,
      trade: read![0],
      before: state.pool,
      signature: landed.signature,
    };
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
    "buys and sales of several sizes fill exactly as quoted, also across the boundary between the floor's tick array and the next, both ways; the trades list reads back what was sent",
    async () => {
      const token = await launchedToken("fills", [SOL]);
      const trader = await world.trader(40n);
      let crossedUp = false;
      for (const amountIn of [SOL / 1_000n, SOL / 10n, SOL, 5n * SOL]) {
        const {
          quote,
          trade: read,
          before,
        } = await trade(trader, token, "buy", amountIn);
        expect(read.side).toBe("buy");
        expect(read.lamports).toBe(amountIn);
        expect(read.tokens).toBe(quote.amountOut);
        expect(read.sqrtPriceAfter).toBe(quote.nextSqrtPrice);
        expect(read.trader).toBe(trader.address);
        const after = (await stateOf(trader.address, token)).pool;
        if (
          arrayOf(before) === before.floor.tickArrayIndex &&
          arrayOf(after) > arrayOf(before)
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
        const {
          quote,
          trade: read,
          before,
        } = await trade(
          trader,
          token,
          "sell",
          (await holding(trader.address, token)) / share
        );
        expect(read.side).toBe("sell");
        expect(read.lamports).toBe(quote.amountOut);
        expect(read.sqrtPriceAfter).toBe(quote.nextSqrtPrice);
        const after = (await stateOf(trader.address, token)).pool;
        if (
          arrayOf(before) > before.floor.tickArrayIndex &&
          arrayOf(after) === after.floor.tickArrayIndex
        )
          crossedDown = true;
      }
      // A small sale (one base unit brings less than a lamport, which the
      // box doesn't quote), then everything that is left: the token account
      // closes with a sale of everything.
      await trade(trader, token, "sell", 10_000_000n);
      const rest = await holding(trader.address, token);
      const { trade: last, before } = await trade(trader, token, "sell", rest, {
        sellsAll: true,
      });
      expect(last.tokens).toBe(rest);
      if (arrayOf(before) > before.floor.tickArrayIndex) crossedDown = true;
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
        })
      );
      const sdkPool = (await stateOf(sdkBuyer.address, token)).pool;
      expect(swapTickArraysOf(sdkPool, "buy")).toEqual([
        sdkPool.top.tickArrayIndex,
      ]);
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
          },
          await getDlmmSwapInstruction(sdkPool, {
            trader: sdkBuyer,
            side: "buy",
            amountIn,
            minimumOut: 1n,
            referralAccount: null,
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
        })
      );
      // Someone else's buy moves the price far more than 2.5% first.
      await trade(mover, token, "buy", 10n * SOL);
      const landed = await land(pending);
      expect(customError(landed.err)).toBe(EXCEEDED_SLIPPAGE);
      expect(
        tradeErrorMessageOn(
          new TradeSendError(
            "failed",
            customError(landed.err),
            landed.signature
          ),
          "dlmm"
        )
      ).toBe(
        "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through. Only the network fee was paid."
      );
    },
    TIMEOUT_MS
  );

  test(
    "a trade made the page's way still fills when someone else's buy lands while the member signs",
    async () => {
      const token = await launchedToken("page", [SOL]);
      const member = await world.trader(2n);
      const other = await world.trader(5n);
      const seen = await stateOf(member.address, token);
      const amountIn = SOL / 200n;
      const seenQuote = quoteBuyOn(seen.pool, amountIn)!;
      let before: DlmmBenchPool | null = null;
      const signature = await makeTrade(
        {
          reader: createTradeChainReader(RPC!),
          network: createTradeNetwork(RPC!),
          sign: async (address, bytes) => {
            expect(address).toBe(member.address);
            // Someone else's buy lands while the member signs.
            await trade(other, token, "buy", SOL / 10n);
            before = (await stateOf(member.address, token)).pool;
            const transaction = getTransactionDecoder().decode(bytes);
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
          treasury: null,
          rents: { tokenAccount: tokenAccountRent, wallet: walletMinimum },
          ownToken: false,
          order: {
            side: "buy",
            amountIn,
            minimumOut: minimumOut(seenQuote.amountOut, DEFAULT_SLIPPAGE_BPS),
          },
          words: { atLeast: String, atMost: String } as never,
        } as never
      );
      traded.push(signature as Signature);
      const read = await tradesIn(signature as Signature, token.pool);
      const quote = quoteBuyOn(before!, amountIn)!;
      expect(read![0].tokens).toBe(quote.amountOut);
      expect(quote.amountOut < seenQuote.amountOut).toBe(true);
    },
    TIMEOUT_MS
  );

  test(
    "every trade was a version 1 transaction that cost its trader 5,000 lamports, filled or refused",
    async () => {
      expect(traded.length).toBeGreaterThan(10);
      for (const signature of traded) {
        const found = await world.rpc
          .getTransaction(signature, {
            commitment: "confirmed",
            encoding: "base64",
            maxSupportedTransactionVersion: 1,
          })
          .send();
        expect(found?.version).toBe(1);
        expect(BigInt(found!.meta!.fee)).toBe(5_000n);
      }
      // The compiler is kit's, as the page's: nothing here signs another way.
      expect(compileTransaction).toBeDefined();
    },
    TIMEOUT_MS
  );
});
