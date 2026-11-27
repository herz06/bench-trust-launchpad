/**
 * What a member's tokens cost, end to end on the DLMM Pro surfnet
 * (helpers.ts), for a token on Meteora DLMM Pro: a token goes live with a
 * member's deposit in its trusted sale, the launch buys with it and the
 * payout pays the member their share; the member then buys more and sells a
 * part, as their browser does (app/lib/amm/trade-instructions.ts), and
 * someone else sends them a few tokens. `loadTokenCosts` then reads the
 * member's history through the surfnet's RPC with the browser's own reader
 * (app/lib/portfolio/history.ts) and says what the tokens held cost, to the
 * lamport:
 *
 * - after the payout: the deposit;
 * - after a buy: the deposit and what the buy paid, the fee included;
 * - after a part sold: that cost's share for what is left, rounded down;
 * - after tokens sent in: the same cost, and the position marked;
 * - a second load with what the first kept reads only what is newer, and
 *   says the same.
 *
 * The buy and the sale are DLMM Pro's `swap`, which the reader finds by the
 * event DLMM Pro writes for the token's pool (app/lib/chain/dlmm-swaps.ts);
 * the payout is Bench's own and touches no pool.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/portfolio-cost.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { getTransferInstruction } from "@solana-program/token";
import type { Address, KeyPairSigner, Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "@/app/generated/bench";
import { getTradeInstructionsFor } from "@/app/lib/amm/trade-instructions";
import { quoteBuyOn, quoteSellOn } from "@/app/lib/amm/trade";
import { createCostStore } from "@/app/lib/portfolio/cost-store";
import {
  createTokenHistoryReader,
  type TokenHistoryReader,
} from "@/app/lib/portfolio/history";
import { loadTokenCosts } from "@/app/lib/portfolio/load-costs";
import { createTradeChainReader, loadTradeState } from "@/app/lib/trade/chain";
import {
  findTraderAccounts,
  newTradeWsolSeed,
} from "@/app/lib/trade/instructions";
import { minimumOut } from "@/app/lib/trade/quote";
import {
  createDlmmWorld,
  RPC,
  SOL,
  TIMEOUT_MS,
  type DlmmWorld,
} from "./helpers";

/** The member's deposit into the owner's trusted sale: what the launch buys with. */
const DEPOSIT = 25_000_000n;
/** The member's buy after the launch. */
const BUY = 300_000_000n;

const world: DlmmWorld = RPC
  ? await createDlmmWorld("cost")
  : (null as unknown as DlmmWorld);

describe.skipIf(!RPC)(
  "what a member's tokens on DLMM Pro cost, read from the surfnet by the browser's own reader: a payout, a buy, a part sold, tokens sent in",
  () => {
    /** The token, its number and its pool, as a page takes them from the chain. */
    let token: { number: number; mint: Address; pool: Address };
    /** The member: the one depositor of the token's trusted sale. */
    let member: KeyPairSigner;
    /** The member's token account of the mint: their associated one. */
    let account: Address;
    /** What the member's account held when each step was read. */
    const steps = { paidOut: 0n, bought: 0n, sold: 0n };

    beforeAll(async () => {
      await world.prepare();
      // The member's deposit, the owner's close, the launch and the payout.
      const launched = await world.launched("cost", [DEPOSIT]);
      const { number } = await world.tokenState(launched.owner);
      const { record } = await world.dlmmPool(launched.mint);
      token = { number, mint: launched.mint, pool: record.pool };
      member = world.signerOf(launched.depositors[0]);
      account = (await findTraderAccounts(member.address, token.mint)).tokens;
    }, TIMEOUT_MS);

    /** What a token account holds: 0 where there is none. */
    const tokens = async (address: Address): Promise<bigint> =>
      (await world.tokenAccount(address))?.amount ?? 0n;

    /** A buy of `amountIn` lamports, or a sale of `amountIn` base units, by `trader`, as the trade box makes one: quoted from the state read just before. */
    async function trade(
      trader: KeyPairSigner,
      side: "buy" | "sell",
      amountIn: bigint
    ): Promise<{ amountOut: bigint; signature: Signature }> {
      const state = await loadTradeState(createTradeChainReader(RPC!), {
        programId: BENCH_PROGRAM_ADDRESS,
        number: token.number,
        mint: token.mint,
        pool: token.pool,
        member: {
          wallet: trader.address,
          ...(await findTraderAccounts(trader.address, token.mint)),
        },
        treasury: null,
      });
      if (!state) throw new Error("the trade box reads no state");
      const quote =
        side === "buy"
          ? quoteBuyOn(state.pool, amountIn)
          : quoteSellOn(state.pool, amountIn);
      if (!quote) throw new Error("no quote: the pool wouldn't fill it");
      const signature = await world.send(
        trader,
        await getTradeInstructionsFor(state.venue, state.pool, {
          trader,
          side,
          amountIn,
          minimumOut: minimumOut(quote.amountOut),
          referralAccount: null,
          // The trade's own wrapped-SOL account, as the page draws one.
          wsol: {
            seed: newTradeWsolSeed(),
            rent: await world.rpc
              .getMinimumBalanceForRentExemption(165n)
              .send(),
          },
        })
      );
      return { amountOut: quote.amountOut, signature };
    }

    /** What `loadTokenCosts` says of the member's tokens now, read through the surfnet with the browser's reader. */
    async function costNow(
      reader: TokenHistoryReader = createTokenHistoryReader(RPC!),
      store: ReturnType<typeof createCostStore> | null = null
    ) {
      const { costs, stopped } = await loadTokenCosts(
        { reader, store, paused: () => false },
        {
          wallet: member.address,
          programId: BENCH_PROGRAM_ADDRESS,
          tokens: [
            {
              mint: token.mint,
              pool: token.pool,
              accounts: [account],
              amount: await tokens(account),
            },
          ],
        }
      );
      expect(stopped).toBe(false);
      return costs.get(token.mint);
    }

    /** A reader that writes down what it is asked. */
    function counting(): TokenHistoryReader & { asked: string[] } {
      const inner = createTokenHistoryReader(RPC!);
      const asked: string[] = [];
      return {
        asked,
        signatures: (address, page) => {
          asked.push(`list until=${page.until ? "set" : "-"}`);
          return inner.signatures(address, page);
        },
        transaction: (signature) => {
          asked.push("tx");
          return inner.transaction(signature);
        },
      };
    }

    test(
      "after the payout: the tokens cost the deposit",
      async () => {
        steps.paidOut = await tokens(account);
        expect(steps.paidOut).toBeGreaterThan(0n);
        expect(await costNow()).toEqual({ invested: DEPOSIT, received: false });
      },
      TIMEOUT_MS
    );

    test(
      "after a buy: the deposit and what the buy paid, the fee included",
      async () => {
        const { amountOut } = await trade(member, "buy", BUY);
        steps.bought = await tokens(account);
        expect(steps.bought - steps.paidOut).toBe(amountOut);
        expect(await costNow()).toEqual({
          invested: DEPOSIT + BUY,
          received: false,
        });
      },
      TIMEOUT_MS
    );

    test(
      "after a part sold: that cost's share for what is left, rounded down",
      async () => {
        const sold = steps.bought / 3n;
        await trade(member, "sell", sold);
        steps.sold = await tokens(account);
        expect(steps.sold).toBe(steps.bought - sold);
        expect(await costNow()).toEqual({
          invested: ((DEPOSIT + BUY) * steps.sold) / steps.bought,
          received: false,
        });
      },
      TIMEOUT_MS
    );

    test(
      "after tokens someone else sent in: the same cost, and the position marked",
      async () => {
        // Someone outside Bench buys, and sends the member a part.
        const outsider = await world.wallet(2n * SOL);
        await trade(outsider, "buy", SOL / 10n);
        const theirs = (await findTraderAccounts(outsider.address, token.mint))
          .tokens;
        const sent = (await tokens(theirs)) / 2n;
        await world.send(
          outsider,
          getTransferInstruction({
            source: theirs,
            destination: account,
            authority: outsider,
            amount: sent,
          })
        );
        expect(await tokens(account)).toBe(steps.sold + sent);
        expect(await costNow()).toEqual({
          invested: ((DEPOSIT + BUY) * steps.sold) / steps.bought,
          received: true,
        });
      },
      TIMEOUT_MS
    );

    test(
      "a second load with what the first kept reads only what is newer, and says the same",
      async () => {
        const memory = new Map<string, string>();
        const store = createCostStore(
          {
            getItem: (key) => memory.get(key) ?? null,
            setItem: (key, value) => void memory.set(key, value),
          },
          "costs"
        );
        const first = counting();
        const said = await costNow(first, store);
        const fetchedFirst = first.asked.filter((a) => a === "tx").length;
        expect(fetchedFirst).toBeGreaterThanOrEqual(4);
        const kept = store.get(token.mint);
        const second = counting();
        expect(await costNow(second, store)).toEqual(said);
        const fetchedSecond = second.asked.filter((a) => a === "tx").length;
        if (kept) {
          // The node said they were final: only what wasn't is read again.
          expect(second.asked[0]).toBe("list until=set");
          expect(fetchedSecond).toBeLessThan(fetchedFirst);
        } else {
          // A node that never says "finalized" leaves nothing to keep.
          expect(fetchedSecond).toBe(fetchedFirst);
        }
        console.log(
          `[dlmm-e2e] first load: ${first.asked.length} requests (${fetchedFirst} transactions); second: ${second.asked.length} (${fetchedSecond}); kept: ${kept ? `up to slot ${kept.slot}` : "nothing"}`
        );
      },
      TIMEOUT_MS
    );
  }
);
