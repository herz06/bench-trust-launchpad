/**
 * The market's numbers for a token on Meteora DLMM Pro, end to end on the
 * DLMM Pro surfnet (helpers.ts), through the server's own readers: the
 * sale's projection (app/lib/market/sale.ts), the market's snapshot
 * (app/lib/server/market-chain.ts), the mark that tells the trades list to
 * read again (market-runtime.ts: tradesMark), and the holders
 * (holders-book.ts).
 *
 * - What a sale shows before its close is what the launch then does: the
 *   real start (100.017 SOL for 100 SOL), the tokens the trusted sale buys,
 *   and the market cap it opens at.
 * - The snapshot's price and market cap are the pool's, and "trusted with"
 *   is what the pull would pay; the trades list's mark moves with every
 *   trade, also one that brings the price back where it was.
 * - The holders are the depositors and the buyers, without the pool's own
 *   token account or Bench's.
 *
 *   DLMM_E2E_RPC=http://127.0.0.1:8897 DLMM_E2E_PROGRAM_SO=anchor/target/deploy/bench.so \
 *     bun test --conditions=react-server tests/dlmm-e2e/market.e2e.test.ts
 */
import { beforeAll, describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { findTokenVaultPda } from "@/app/generated/bench";
import { findDlmmReserveAddress } from "@/app/lib/dlmm/addresses";
import { pullLamports } from "@/app/lib/dlmm/numbers";
import { tokenMarketCapLamports } from "@/app/lib/market/numbers";
import { projectedOpening, saleStartingMarketCap } from "@/app/lib/market/sale";
import {
  createHoldersRpc,
  findOwnTokenAccounts,
  readHolders,
} from "@/app/lib/server/holders-book";
import { readLaunchRecord } from "@/app/lib/server/launch-chain";
import { readMarketSnapshot } from "@/app/lib/server/market-chain";
import { tradesMark } from "@/app/lib/server/market-runtime";
import { createAccountReader } from "@/app/lib/server/token-chain";
import {
  createDlmmWorld,
  RPC,
  SOL,
  STARTING_MARKET_CAP,
  TICK_SPACING,
  TIMEOUT_MS,
  type DlmmWorld,
} from "./helpers";

const world: DlmmWorld = RPC
  ? await createDlmmWorld("market")
  : (null as unknown as DlmmWorld);

describe.skipIf(!RPC)("a token on DLMM Pro: the market's numbers", () => {
  beforeAll(async () => {
    await world.prepare();
  }, TIMEOUT_MS);

  /** The snapshot's row of one token, as the market's routes answer from it. */
  async function rowOf(ownerId: string, mint: Address) {
    const { number } = await world.tokenState(ownerId);
    const snapshot = await readMarketSnapshot({
      reader: createAccountReader(RPC!),
      listLiveTokens: async () => [{ number, mint }],
    });
    expect(snapshot.leftOut).toBe(0);
    expect(snapshot.tokens).toHaveLength(1);
    return snapshot.tokens[0];
  }

  test(
    "what a sale shows before its close is what the launch does: the real start, the tokens it buys and the market cap it opens at",
    async () => {
      // With nothing committed: the market cap at the floor DLMM Pro's grid
      // puts nearest 100 SOL.
      expect(saleStartingMarketCap(STARTING_MARKET_CAP, TICK_SPACING)).toBe(
        100_017_488_818n
      );
      const deposits = [SOL / 2n, (3n * SOL) / 4n];
      const presale = deposits[0] + deposits[1];
      const projected = projectedOpening(
        STARTING_MARKET_CAP,
        presale,
        TICK_SPACING
      );
      const { owner, mint } = await world.launched("projection", deposits);
      const record = (await readLaunchRecord(world.reader(), mint))!;
      expect(record.tokensBought).toBe(projected.tokens);
      const row = await rowOf(owner, mint);
      expect(row.marketCapLamports).toBe(projected.marketCapLamports);
    },
    TIMEOUT_MS
  );

  test(
    "the snapshot's price and market cap are the pool's, \"trusted with\" is what the pull would pay, and the trades list's mark moves with every trade, also one that brings the price back",
    async () => {
      const { owner, mint } = await world.launched("snapshot", [SOL]);
      const before = await rowOf(owner, mint);
      const { record, pool } = await world.dlmmPool(mint);
      expect(before.pool).toBe(record.pool);
      expect(before.sqrtPrice).toBe(pool!.sqrtPrice);
      expect(before.marketCapLamports).toBe(
        tokenMarketCapLamports(pool!.sqrtPrice)
      );
      const vault = (await world.tokenAccount(
        (await findTokenVaultPda({ mint }))[0]
      ))!;
      expect(before.trustedWithLamports).toBe(
        pullLamports(pool!, {
          vaultTokens: vault.amount,
          orderLamports: record.orderLamports,
          orderSaleTokens: record.orderSaleTokens,
        })
      );

      const buyer = await world.trader(10n);
      await world.buy(buyer, mint, SOL);
      const after = await rowOf(owner, mint);
      expect(after.sqrtPrice > before.sqrtPrice).toBe(true);
      expect(after.feesTaken > before.feesTaken).toBe(true);
      expect(tradesMark(after)).not.toBe(tradesMark(before));
      expect(after.trustedWithLamports > before.trustedWithLamports).toBe(true);
    },
    TIMEOUT_MS
  );

  test(
    "the holders are the depositors and the buyers, without the pool's own token account or Bench's",
    async () => {
      const { owner, mint, depositors } = await world.launched("holders", [
        SOL / 2n,
        SOL / 4n,
      ]);
      const buyer = await world.trader(5n);
      await world.buy(buyer, mint, SOL / 10n);
      const { record } = await world.dlmmPool(mint);
      const own = await findOwnTokenAccounts({ mint, pool: record.pool });
      expect(own).toContain(
        await findDlmmReserveAddress({ mint, pool: record.pool })
      );
      const { holders } = await readHolders(createHoldersRpc(RPC!), {
        mint,
        pool: record.pool,
      });
      const wallets = holders.map((holder) => holder.wallet).sort();
      expect(wallets).toEqual(
        [...depositors.map((id) => world.walletOf(id)), buyer.address].sort()
      );
      // The reserve holds the unsold supply: none of it is anyone's.
      const reserve = await world.tokenAccount(
        await findDlmmReserveAddress({ mint, pool: record.pool })
      );
      expect(reserve!.amount).toBeGreaterThan(0n);
      // The owner holds none: they never get tokens.
      expect(wallets).not.toContain(world.walletOf(owner));
    },
    TIMEOUT_MS
  );
});
