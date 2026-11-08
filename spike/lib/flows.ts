import { Keypair, PublicKey } from "@solana/web3.js";
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { PoolState } from "@meteora-ag/cp-amm-sdk";
import { Role } from "./env";
import { createTestToken, grindMint } from "./mint";
import {
  LiquidityChangeEvent,
  TestPool,
  createTestPool,
  lockPermanently,
  removeAll,
  swap,
} from "./pool";
import {
  ANCHOR_DIVISOR,
  Decimal,
  Template,
  U32_MAX,
  big,
  bn,
  docBaseFee,
  poolFeesFor,
} from "./template";
import { Ctx, Sent, sendIxs } from "./tx";

export type Wallets = Record<Role, Keypair>;

/**
 * A launched test token: ground mint with the full supply in the owner's account
 * (the vault stand-in), pool with the doc's fees, then the presale buy made by
 * the owner (the program's sale vault stand-in). The tokens it buys belong to the
 * depositors, so they move to `presaleTokensTo` (default: the holder) and are
 * not part of a later restart.
 */
export async function launchTestPool(
  ctx: Ctx,
  w: Wallets,
  t: Template,
  presaleLamports: bigint,
  name: string,
  presaleTokensTo: PublicKey = w.holder.publicKey
): Promise<TestPool> {
  const ground = grindMint();
  const token = await createTestToken(ctx, {
    mint: ground.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: `${name}: create mint`,
  });
  const pool = await createTestPool(ctx, {
    template: t,
    mint: token.mint,
    poolPayer: w.owner,
    creator: w.owner.publicKey,
    tokenAAmount: t.supply,
    poolFees: poolFeesFor(docBaseFee(U32_MAX)),
    label: `${name}: create pool`,
  });
  if (presaleLamports > 0n) {
    const presale = await swap(ctx, {
      pool: pool.pool,
      trader: w.owner,
      inputMint: NATIVE_MINT,
      amountIn: bn(presaleLamports),
      label: `${name}: presale buy`,
    });
    const from = getAssociatedTokenAddressSync(pool.mint, w.owner.publicKey);
    const to = getAssociatedTokenAddressSync(pool.mint, presaleTokensTo, true);
    await sendIxs(
      ctx,
      [
        createAssociatedTokenAccountIdempotentInstruction(
          ctx.payer.publicKey,
          to,
          presaleTokensTo,
          pool.mint
        ),
        createTransferInstruction(
          from,
          to,
          w.owner.publicKey,
          BigInt(presale.event.swapResult.outputAmount.toString())
        ),
      ],
      [ctx.payer, w.owner],
      `${name}: presale tokens to the depositors`
    );
  }
  return pool;
}

export interface Pulled {
  pool: TestPool;
  /** Permanently locked anchor liquidity (Q64). */
  lock: bigint;
  /** Pool state right after the pull: only the anchor is left. */
  state: PoolState;
  removed: { sent: Sent; event: LiquidityChangeEvent };
  /** The owner's token account for the mint: the vault stand-in. */
  vaultAta: PublicKey;
}

/** The pull: lock the anchor (launch liquidity / ANCHOR_DIVISOR), then remove all unlocked liquidity. */
export async function pullWithAnchor(
  ctx: Ctx,
  w: Wallets,
  pool: TestPool,
  name: string
): Promise<Pulled> {
  const total = big(
    (await ctx.cpAmm.fetchPositionState(pool.position)).unlockedLiquidity
  );
  const lock = total / ANCHOR_DIVISOR;
  await lockPermanently(ctx, {
    pool,
    owner: w.owner,
    liquidity: bn(lock),
    label: `${name}: lock anchor`,
  });
  const removed = await removeAll(ctx, {
    pool,
    owner: w.owner,
    label: `${name}: pull (remove all)`,
  });
  return {
    pool,
    lock,
    state: await ctx.cpAmm.fetchPoolState(pool.pool),
    removed,
    vaultAta: getAssociatedTokenAddressSync(pool.mint, w.owner.publicKey),
  };
}

export async function tokenBalance(ctx: Ctx, ata: PublicKey): Promise<bigint> {
  return BigInt(
    (await ctx.connection.getTokenAccountBalance(ata, "confirmed")).value.amount
  );
}

/** Price relative to the template's start price. */
export function priceRatio(state: PoolState, t: Template): Decimal {
  return new Decimal(state.sqrtPrice.toString())
    .div(t.sqrtMinPrice.toString())
    .pow(2);
}
