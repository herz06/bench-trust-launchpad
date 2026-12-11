/**
 * What a fee claim or a collection would move for one live token
 * (docs/creator-withdrawal-model.md, Requirement 5 and Fees), from what the
 * chain holds: the fees the program's position in the token's pool hasn't
 * claimed, the token's SOL vault and the program's fee account.
 *
 * Both instructions take all of the position's unclaimed fees out at once and
 * split them the same way:
 * - `dlmm_claim_fees` (the owner): Bench's half goes to `["bench_fees"]`;
 *   the owner is paid the rest and everything that already waits for them
 *   in the token's SOL vault.
 * - `dlmm_collect_fees` (anyone, for Bench): Bench's half goes to
 *   `["bench_fees"]`; the rest stays in the token's SOL vault, where it
 *   waits for the owner.
 *
 * How much a position hasn't claimed is DLMM Pro's to work out, from the
 * pool and the position as it keeps them (app/lib/dlmm/fee-read.ts). The
 * split from there on is Bench's program's, so it takes the amount and no
 * pool.
 *
 * Pure arithmetic: the owner's page shows these numbers, and Bench's backend
 * checks the same ones before it pays for a transaction. `claimRefusal` is
 * the rule both use for a claim that isn't made.
 */
import { isPlainWallet, type WalletAccount } from "../chain/plain-wallet";
import { benchShare } from "./claimable";

export type FeePreview = {
  /** The position's unclaimed fees, in lamports: what either instruction takes out. */
  fees: bigint;
  /**
   * Bench's half of them: what a collection brings Bench. 0 if the program's
   * fee account couldn't take it (it doesn't exist yet and the half is below
   * the rent minimum); a collection is then refused.
   */
  bench: bigint;
  /** What already waits for the owner in the token's SOL vault. */
  waiting: bigint;
  /** What a claim pays the owner: the fees that aren't Bench's, and what waits. */
  owner: bigint;
};

export type FeePreviewInput = {
  /**
   * The position's unclaimed fees, in lamports, as the token's AMM works
   * them out from its own pool and position.
   */
  fees: bigint;
  /** Lamports in the token's SOL vault, `["sale_vault", mint]`. */
  saleVaultLamports: bigint;
  /** Lamports in the program's fee account, `["bench_fees"]`; 0 if it doesn't exist. */
  benchFeesLamports: bigint;
  /** The rent minimum of an account without data, on this cluster. */
  rentMinimum: bigint;
};

/** What `dlmm_claim_fees` and `dlmm_collect_fees` would move right now. */
export function previewFees(input: FeePreviewInput): FeePreview {
  const { fees } = input;
  const bench = benchShare(fees, input.benchFeesLamports, input.rentMinimum);
  // Everything in the SOL vault above its own rent minimum is the owner's.
  const waiting =
    input.saleVaultLamports > input.rentMinimum
      ? input.saleVaultLamports - input.rentMinimum
      : 0n;
  return { fees, bench, waiting, owner: fees - bench + waiting };
}

/**
 * Whether the owner's wallet, `wallet` as the chain has it, can be paid
 * `payout`. Bench's program pays SOL only into a plain wallet
 * (../chain/plain-wallet.ts; the audit's finding S003, 2026-11-26), and
 * Solana refuses a payment that leaves a wallet below its rent minimum, so
 * an empty one can't be paid less than that. The program refuses any other
 * claim (`OwnerNotSystemOwned`, `OwnerHasData`, `OwnerBelowRent`), and
 * nothing moves.
 */
export function walletCanTake(
  payout: bigint,
  wallet: WalletAccount,
  rentMinimum: bigint
): boolean {
  return (
    isPlainWallet(wallet) && (wallet?.lamports ?? 0n) + payout >= rentMinimum
  );
}

/**
 * The smallest payout Bench relays a claim for: the fee Bench pays for it,
 * two signatures. Bench's rule only. The program takes any claim that pays
 * the owner something, and an owner can always send one themselves.
 */
export const CLAIM_MIN_PAYOUT_LAMPORTS = 10_000n;

/** Why Bench doesn't relay a claim; the codes of `POST /api/claim-fees/prepare`. */
export type ClaimRefusal =
  /**
   * The owner's wallet isn't a plain wallet any more (../chain/plain-
   * wallet.ts): the program pays a claim into none other (its
   * `OwnerNotSystemOwned` and `OwnerHasData`), so the fees stay in the
   * position, and what waits stays in the token's SOL vault.
   */
  | "owner_not_wallet"
  /** No fees, and nothing waiting for the owner (the program's `NothingToClaim`). */
  | "nothing_to_claim"
  /** The payout would leave the owner's wallet below its rent minimum (the program's `OwnerBelowRent`). */
  | "owner_below_rent"
  /** The payout is below CLAIM_MIN_PAYOUT_LAMPORTS: Bench's rule, not the program's. */
  | "below_minimum"
  /**
   * DLMM Pro only: DLMM Pro opened the token's pool to everyone, and nothing
   * waits for the owner in the token's SOL vault. Such a pool earns them no
   * more fees, and the program's claim of it pays out only what waits there
   * (docs/dlmm-pro.md, section 2, item 6): nothing is left to claim. Never
   * from `claimRefusal`: the readers of the pool say it.
   */
  | "claims_ended"
  /**
   * DLMM Pro only: Meteora's switch over the whole of DLMM Pro has a group
   * a claim needs off (app/lib/dlmm/circuit-breaker.ts), and DLMM Pro
   * refuses every claim until it is on again (its `ActionDisabled`). The
   * fees stay in the position and keep adding up. Never for a pool DLMM
   * Pro opened, whose claim makes no call into it, and never from
   * `claimRefusal`: the readers of the switch say it.
   */
  | "claims_paused";

/**
 * Why a claim that would pay `payout` into the owner's wallet, `wallet` as
 * the chain has it (null where nothing lives), is refused, or null if Bench
 * relays it. One rule for the owner's page and for Bench's backend, in the
 * order the backend answers. A wallet that isn't plain comes first, as the
 * program checks it before anything else: no fees, and nothing the wallet
 * holds, would make that claim go through.
 */
export function claimRefusal(
  payout: bigint,
  wallet: WalletAccount,
  rentMinimum: bigint
): ClaimRefusal | null {
  if (!isPlainWallet(wallet)) return "owner_not_wallet";
  if (payout === 0n) return "nothing_to_claim";
  if (!walletCanTake(payout, wallet, rentMinimum)) return "owner_below_rent";
  if (payout < CLAIM_MIN_PAYOUT_LAMPORTS) return "below_minimum";
  return null;
}
