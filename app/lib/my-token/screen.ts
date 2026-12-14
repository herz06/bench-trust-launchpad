/**
 * What the owner's My Token page shows, as plain functions
 * (app/components/site/profile-view.tsx draws it; docs/docs-index.md, step
 * 9, part 7). Everything here is worked out from what the owner's own
 * browser read from the chain: their token's state, its launch record and
 * pool (app/lib/pull/chain.ts: loadPullInput, read when the page opens and
 * every 20 seconds), their pull keys, and what a fee claim would pay
 * (app/lib/claim-fees/chain.ts: loadClaimable). No server-only code.
 *
 * The four controls:
 * - **Close trusted sale**: offered while the sale is open (or open again
 *   after a lapse, from a day after it: depositors get that day to take their
 *   SOL back) and holds SOL, once launches are open on Bench, and only with a
 *   passkey set up: the program refuses `close_sale` without a pull key, so
 *   the page sends the owner to Settings instead and sends nothing. Closing
 *   itself never asks for the passkey. While Bench has paused closing for
 *   everyone (the server's CLOSES_PAUSED), the page says so in place of the
 *   offer (close-sale/paused.ts: `ALL_CLOSES_PAUSED_TEXT`).
 * - **Claim fees**: on a live token, with the backend's own reason where no
 *   claim is offered (claim-fees/preview.ts: claimRefusal). A pool that was
 *   opened to everyone earns no more fees: what already waited for the
 *   owner is still offered, and says why it is all there is.
 * - **Publish profile**: permanent, asked twice by the page.
 * - **Pull liquidity**: the one place the passkey is asked for. Not while the
 *   token's pool is paused (DLMM Pro refuses), not without a passkey
 *   (Settings), not where no SOL is behind the token, not while the owner's
 *   wallet isn't a plain wallet any more (the pull would pay nothing into
 *   it: its SOL would stay in the token's SOL vault), not while it holds
 *   less than the pull costs it (its rent minimum, the fee and Jito's tip:
 *   the owner pays them, decided 2026-11-13), not before the code
 *   a pull needs is loaded, and only from what was read less than 45 seconds
 *   before it starts (a blockhash lasts about a minute): a pull that would
 *   start from an older read starts nothing, and the page reads again.
 *
 * A retired token (app/lib/pull/chain.ts: "retired") shows one sentence,
 * `RETIRED_TOKEN_TEXT`, and none of the four.
 */
import type { Claimable } from "../claim-fees/chain";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import { closableFrom, salePhaseOf } from "../market/sale";
import type { OwnSale, PullReadiness } from "../pull/chain";
import { walletNeedsFor } from "../pull/client";

/** The owner's token as the page shows it. */
export type MyTokenView =
  /** No token yet: it opens with the owner's first connection. */
  | { kind: "none" }
  /** Its trusted sale runs: open, closed while the launch is on its way, or open again after a close lapsed. */
  | {
      kind: "sale";
      mint: string;
      sale: OwnSale;
      phase: "open" | "closed" | "lapsed";
    }
  /** Its state says live, and its launch record isn't readable yet: the launch is just landing. */
  | { kind: "launching"; mint: string }
  /** A retired token: nothing can be traded, claimed or pulled here any more. `pulls` is how often its owner pulled. */
  | { kind: "retired"; mint: string; pulls: number }
  | {
      kind: "live";
      mint: string;
      pool: string;
      pulls: number;
      /**
       * Only where it is so: DLMM Pro opened the token's pool to everyone
       * (holders bought every token in it). The program refuses its pull
       * for good, and its fees are no longer claimed: a claim pays only
       * what already waited for the owner.
       */
      opened?: true;
      /**
       * The pool's accounts as the token's DLMM Pro record names them, read
       * from the chain with the rest. Its fee claim names them
       * (app/lib/claim-fees: loadClaimable, claimFees).
       */
      dlmm: DlmmPoolAccounts;
    };

/** What My Token shows for a retired token, and all it shows (`MyTokenView` "retired"). */
export const RETIRED_TOKEN_TEXT =
  "This test token was retired when Bench moved to DLMM Pro. It can't be traded, claimed or pulled here any more.";

export function myTokenOf(
  readiness: PullReadiness,
  nowSeconds: number
): MyTokenView {
  switch (readiness.status) {
    case "no-token":
      return { kind: "none" };
    case "not-live": {
      if (!readiness.sale) return { kind: "launching", mint: readiness.mint };
      const phase = salePhaseOf(readiness.sale, BigInt(nowSeconds));
      // The state may say live in between two reads: the launch is landing.
      if (phase === "live") return { kind: "launching", mint: readiness.mint };
      return {
        kind: "sale",
        mint: readiness.mint,
        sale: readiness.sale,
        phase,
      };
    }
    case "retired":
      return {
        kind: "retired",
        mint: readiness.mint,
        pulls: readiness.pulls,
      };
    case "pool-opened":
      return {
        kind: "live",
        mint: readiness.mint,
        pool: readiness.pool,
        pulls: readiness.pulls,
        opened: true,
        dlmm: readiness.dlmm,
      };
    // A paused pool's token is live as any other: its fees are claimed as
    // usual, with its pool's accounts.
    case "pool-paused":
      return {
        kind: "live",
        mint: readiness.mint,
        pool: readiness.pool,
        pulls: readiness.pulls,
        dlmm: readiness.dlmm,
      };
    case "no-pull-keys":
      return {
        kind: "live",
        mint: readiness.mint,
        pool: readiness.pool,
        pulls: readiness.pulls,
        dlmm: readiness.dlmm,
      };
    case "ready":
      return {
        kind: "live",
        mint: readiness.input.mint,
        pool: readiness.input.pool,
        pulls: readiness.pulls,
        dlmm: readiness.input.dlmm,
      };
  }
}

/** What the close's control offers. */
export type CloseBox =
  | { kind: "offer"; committed: bigint }
  /** The sale could close, but Bench has paused closing for everyone for now (close-sale/paused.ts). */
  | { kind: "paused" }
  /** Closed: the launch is on its way, nothing moves. */
  | { kind: "closed" }
  /** Open again after a lapse, and closable only from `from` (unix time): depositors get a day first. */
  | { kind: "reopened"; from: bigint }
  /** Bench hasn't opened launches yet. */
  | { kind: "launches_closed" }
  /** Nothing committed yet: there is nothing to launch with. */
  | { kind: "empty" }
  /** No passkey set up: the program refuses a close without one. */
  | { kind: "no_passkey" };

export function closeBoxOf(input: {
  view: MyTokenView;
  /** Whether Bench's settings have launches open; null while not known. */
  launchesOpen: boolean | null;
  /** Whether the owner has a passkey (a pull key) set up; null while not known. */
  hasPasskey: boolean | null;
  /** Whether Bench has paused closing for everyone, as Bench said it; null while not known. */
  allClosesPaused: boolean | null;
  /** Unix time now. */
  nowSeconds: number;
}): CloseBox | null {
  const { view } = input;
  if (view.kind !== "sale") return null;
  if (view.phase === "closed") return { kind: "closed" };
  const from = closableFrom(view.sale);
  if (from > BigInt(input.nowSeconds)) return { kind: "reopened", from };
  if (input.launchesOpen === false) return { kind: "launches_closed" };
  if (view.sale.presaleTotal === 0n) return { kind: "empty" };
  if (input.hasPasskey === false) return { kind: "no_passkey" };
  // In place of the offer only: a sale that couldn't close anyway keeps its
  // own reason, which is the one its owner can do something about.
  if (input.allClosesPaused === true) return { kind: "paused" };
  return { kind: "offer", committed: view.sale.presaleTotal };
}

/** What the claim's control offers. */
export type ClaimBox =
  | {
      kind: "offer";
      payout: bigint;
      /**
       * Only where it is so: the token's pool was opened to everyone and
       * earns no more fees, so `payout` is what already waited for the
       * owner (claim-fees/chain.ts: Claimable.opened).
       */
      opened?: true;
    }
  | { kind: "refused"; why: string }
  | { kind: "loading" };

/**
 * What the claim's control says where the token's pool was opened to
 * everyone and something still waits for the owner (`ClaimBox.opened`): the
 * claim is offered, and this says why it is all there is.
 */
export const CLAIM_OPENED_TEXT =
  "Your pool was opened to everyone, so it earns you no more fees. What was already waiting for you can still be claimed.";

/**
 * What the claim's control says where the owner's wallet isn't a plain
 * wallet any more (claim-fees/preview.ts: "owner_not_wallet"): the program
 * pays a claim into none other, and Bench names no other wallet to pay
 * instead (decided 2026-11-26).
 */
export const WALLET_NOT_PLAIN_CLAIM_TEXT =
  "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. Your fees stay where they are, and Bench has no way yet to pay them to another wallet.";

/** The backend's reason a claim isn't offered, in plain words (claim-fees/preview.ts: claimRefusal). */
export function claimRefusalText(
  refusal: NonNullable<Claimable["refusal"]>,
  money: (lamports: bigint) => string,
  claimable: Pick<Claimable, "owner" | "walletLamports" | "rentMinimum">
): string {
  switch (refusal) {
    case "owner_not_wallet":
      return WALLET_NOT_PLAIN_CLAIM_TEXT;
    case "nothing_to_claim":
      return "No fees to claim right now.";
    case "owner_below_rent":
      return `A claim of ${money(claimable.owner)} would leave your wallet below the minimum the network asks a wallet to hold. Add some SOL to your wallet first, or wait until more fees have come in.`;
    case "below_minimum":
      return `${money(claimable.owner)} is waiting: a claim is made from 0.00001 SOL on.`;
    case "claims_ended":
      return "Holders bought every token in your pool, which opened it to everyone. Fees can no longer be claimed.";
    case "claims_paused":
      return CLAIMS_PAUSED_TEXT;
  }
}

/**
 * What the claim's control says while Meteora's switch over the whole of
 * DLMM Pro has fee claims off (claim-fees/preview.ts: "claims_paused"). A
 * sentence of the plan's (step 58), the user's to change.
 */
export const CLAIMS_PAUSED_TEXT =
  "Fee claims are paused at Meteora right now. Your fees keep adding up and can be claimed once it reopens.";

export function claimBoxOf(
  view: MyTokenView,
  claimable: Claimable | null | undefined,
  money: (lamports: bigint) => string
): ClaimBox | null {
  if (view.kind !== "live") return null;
  if (!claimable) return { kind: "loading" };
  if (claimable.payable)
    return {
      kind: "offer",
      payout: claimable.owner,
      ...(claimable.opened ? { opened: true as const } : {}),
    };
  return {
    kind: "refused",
    why: claimable.refusal
      ? claimRefusalText(claimable.refusal, money, claimable)
      : "No fees to claim right now.",
  };
}

/** What the pull's control offers. */
export type PullBox =
  | { kind: "offer" }
  /** DLMM Pro opened the token's pool to everyone: the program refuses every pull of it, for good. */
  | { kind: "ended" }
  /**
   * Meteora's operators paused the token's pool, or switched off a group of
   * actions a pull needs across DLMM Pro (pull/chain.ts: "pool-paused"):
   * DLMM Pro refuses a pull until it is switched on again, passkey or not.
   * Fee claims go on, but where `claimsPaused` says the switch has them off
   * too.
   */
  | { kind: "paused"; claimsPaused?: true }
  | { kind: "no_passkey" }
  /** What a pull is built from is being loaded again (older than 45 seconds). */
  | { kind: "loading" }
  /** No SOL behind the token right now (after a pull, until someone buys): nothing to pull. */
  | { kind: "nothing" }
  /**
   * The owner's wallet isn't a plain wallet any more (app/lib/chain/plain-
   * wallet.ts): a pull would pay nothing into it, and its SOL would stay in
   * the token's SOL vault (the audit's finding S003, 2026-11-26). Nothing is
   * asked of the passkey.
   */
  | { kind: "wallet_not_plain" }
  /**
   * The owner's wallet holds less than `needs`: its rent minimum, the
   * pull's fee and, with `tip`, Jito's tip, which the owner pays. Nothing
   * is asked of the passkey until it holds that much.
   */
  | { kind: "wallet_short"; needs: bigint; tip: boolean };

/**
 * What the pull's control says where the owner's wallet isn't a plain
 * wallet any more (`PullBox` "wallet_not_plain"). Bench names no other
 * wallet to pay instead (decided 2026-11-26).
 */
export const WALLET_NOT_PLAIN_PULL_TEXT =
  "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. A pull would leave its SOL in your token's vault, and Bench has no way yet to pay it to another wallet.";

/** What the pull's control says while the token's pool is paused and its fees can be claimed (`PullBox` "paused"). */
export const PULL_PAUSED_TEXT =
  "Your token's pool is paused right now, so you can't pull until it reopens. You can still claim your fees.";

/**
 * What the pull's control says while the token's pool is paused and fee
 * claims are too (`PullBox` "paused", `claimsPaused`): the claim's control
 * says so in its own words (CLAIMS_PAUSED_TEXT). Also what a pull the
 * relay refused for a pause says (errors.ts: "pool_paused").
 */
export const PULL_PAUSED_ONLY_TEXT =
  "Your token's pool is paused right now, so you can't pull until it reopens.";

/**
 * What the claim's control says (profile-view.tsx), by its box: what is
 * offered, with why it is all there is for an opened pool; that it is being
 * read; or the backend's reason none is offered. `money` writes an amount.
 */
export function claimBoxText(
  box: ClaimBox,
  money: (lamports: bigint) => string
): string {
  if (box.kind === "offer")
    return box.opened
      ? CLAIM_OPENED_TEXT
      : `${money(box.payout)} ready to claim. All of it goes to your wallet in one go.`;
  return box.kind === "loading" ? "Reading what you can claim…" : box.why;
}

/**
 * What the pull's control says (profile-view.tsx), by its box. `trustedWith`
 * is what a pull takes, as the page writes it; `least` writes the least a
 * wallet must hold, rounded up.
 */
export function pullBoxText(
  box: PullBox,
  words: { trustedWith: string; least: (lamports: bigint) => string }
): string {
  switch (box.kind) {
    case "offer":
      return `Take all ${words.trustedWith}. Holders keep their tokens, and your profile becomes public. Your passkey approves it.`;

    case "ended":
      return "Holders bought every token in your pool, which opened it to everyone. Pulls have ended for good.";
    case "paused":
      return box.claimsPaused ? PULL_PAUSED_ONLY_TEXT : PULL_PAUSED_TEXT;
    case "no_passkey":
      // In the words of the close card's (the user, 2026-12-02).
      return "Pulling liquidity requires you to fully set up your passkey first.";
    case "nothing":
      return "There is no SOL behind your token right now, so there is nothing to pull.";
    case "wallet_not_plain":
      return WALLET_NOT_PLAIN_PULL_TEXT;
    case "wallet_short":
      return pullWalletShortText(box, words.least);
    case "loading":
      return "Getting the pull ready…";
  }
}

/** How old what a pull is built from may be: a blockhash lasts about a minute, and the relay needs the rest. */
export const PULL_INPUT_MAX_AGE_MS = 45_000;

export function pullBoxOf(input: {
  view: MyTokenView;
  readiness: PullReadiness;
  /** When `readiness` was read, in milliseconds. */
  loadedAt: number;
  /**
   * The page's clock, which moves every few seconds: a read that came in
   * since its last tick is as fresh as can be. Pressing Pull checks again
   * with the exact time (pullMayStart).
   */
  nowMs: number;
  /** The SOL behind the token (the market's "trusted with"), in lamports; null while not known. */
  trustedLamports: bigint | null;
  /**
   * How many pulls the market's answer counts (its token's `pulls`); null
   * without one. Fewer than the chain shows (`readiness.pulls`) means the
   * answer was read before the owner's latest pull, whose "trusted with" that
   * pull took.
   */
  marketPulls: number | null;
  /** Whether the code a pull needs (the passkey's, the wallet's and its settings) is loaded. */
  prepared: boolean;
}): PullBox | null {
  if (input.view.kind !== "live") return null;
  switch (input.readiness.status) {
    case "pool-opened":
      return { kind: "ended" };
    // "Trusted with" reads 0 meanwhile: the pause is said instead of "nothing".
    case "pool-paused":
      return input.readiness.claimsPaused
        ? { kind: "paused", claimsPaused: true }
        : { kind: "paused" };
    case "no-pull-keys":
      return { kind: "no_passkey" };
    case "ready": {
      // A market answer from before the owner's latest pull counts what that
      // pull took: nothing is behind the token until someone buys again.
      // Unknown ("trusted with" null, no answer) never stops a pull.
      const stale =
        input.marketPulls !== null && input.marketPulls < input.readiness.pulls;
      if (stale || input.trustedLamports === 0n) return { kind: "nothing" };
      const pull = input.readiness.input;
      // Said before what the wallet holds: no SOL put in would make the pull
      // pay into it.
      if (!pull.walletPlain) return { kind: "wallet_not_plain" };
      const needs = walletNeedsFor(pull);
      if (pull.walletLamports < needs)
        return {
          kind: "wallet_short",
          needs,
          tip: pull.config.tip !== null,
        };
      return !input.prepared ||
        !pullMayStart({
          loadedAt: input.loadedAt,
          nowMs: Math.max(input.nowMs, input.loadedAt),
        })
        ? { kind: "loading" }
        : { kind: "offer" };
    }
    default:
      return null;
  }
}

/**
 * Why no pull is offered while the owner's wallet holds too little, in
 * plain words. `least` writes the amount as a least amount (money.ts:
 * lamportsRounded, upwards), so that depositing what it names is enough.
 */
export function pullWalletShortText(
  box: { needs: bigint; tip: boolean },
  least: (lamports: bigint) => string
): string {
  return `Your wallet needs at least ${least(box.needs)} to pull: ${
    box.tip
      ? "the network fee and Jito's tip are paid from it"
      : "the network fee is paid from it"
  }. Deposit some SOL first.`;
}

/** Whether a pull may start now from what was read at `loadedAt`. */
export function pullMayStart(input: {
  loadedAt: number;
  nowMs: number;
}): boolean {
  const age = input.nowMs - input.loadedAt;
  return age >= 0 && age <= PULL_INPUT_MAX_AGE_MS;
}

/** Until when a pull started from what was read at `loadedAt` may go on before it reaches Bench. */
export function pullDeadline(loadedAt: number): number {
  return loadedAt + PULL_INPUT_MAX_AGE_MS;
}

/** What the publish control offers. */
export type PublishBox =
  | { kind: "offer" }
  /** Published: for good. */
  | { kind: "published" }
  /** Not published, but public anyway: the owner has pulled. */
  | { kind: "public_by_pull" };

export function publishBoxOf(published: boolean, pulls: number): PublishBox {
  if (published) return { kind: "published" };
  if (pulls > 0) return { kind: "public_by_pull" };
  return { kind: "offer" };
}

/** Whether everyone may see who is behind the token: published, or pulled (app/lib/server/visibility.ts). */
export function profileIsPublic(published: boolean, pulls: number): boolean {
  return published || pulls > 0;
}
