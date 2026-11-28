import "server-only";
import type { Address } from "@solana/kit";
import type { TrustLevelStore } from "./trust-levels";

/**
 * The pruning of a sale's unused levels (the second review's H-20): every
 * deposit's prepare stores the order's level before anything is signed, so
 * levels that never came in (approvals not signed in time, level changes
 * that replaced them) would otherwise stay until the token's payouts, and
 * for good where it never launches. A prepare sets the pruning off
 * (trusted-sale-relay.ts: `pruneLevels`); the store deletes only rows no
 * ticket holds and that nobody prepared for an hour (trust-levels.ts:
 * `pruneUnused`, UNUSED_LEVEL_KEPT_MS).
 */

/** One server instance prunes one sale's levels at most once in this long. */
export const PRUNE_INTERVAL_MS = 10 * 60_000;

export type LevelPrunerDependencies = {
  store: Pick<TrustLevelStore, "pruneUnused">;
  /**
   * The seals `mint`'s tickets hold, as lower-case hex: those of the tickets
   * that hold a deposit (launch-chain.ts: listUnpaidTickets).
   */
  heldSeals(mint: Address): Promise<ReadonlySet<string>>;
  /**
   * Keeps the pruning alive after the answer (next/server's `after`).
   * Without it, or on a host where it throws, the pruning runs as far as
   * the host lets it.
   */
  keepAlive?(work: Promise<unknown>): void;
  /** Milliseconds; tests inject. */
  now?: () => number;
  /** When each sale was last pruned by this instance (the module's own by default). */
  lastPruned?: Map<Address, number>;
};

/** When each sale was last pruned by this server instance. */
const pruned = new Map<Address, number>();

/**
 * `prune(mint)`: prunes `mint`'s unused levels, at most once per
 * PRUNE_INTERVAL_MS per sale and server instance, after the answer. Never
 * throws and logs nothing: the listing's errors may name the RPC's URL,
 * which may carry an API key. A pruning that fails is tried again by a
 * prepare after the interval.
 */
export function createLevelPruner(
  deps: LevelPrunerDependencies
): (mint: Address) => void {
  const now = deps.now ?? Date.now;
  const last = deps.lastPruned ?? pruned;
  return (mint) => {
    const at = now();
    const before = last.get(mint);
    if (before !== undefined && at - before < PRUNE_INTERVAL_MS) return;
    last.set(mint, at);
    const work = (async () => {
      const held = await deps.heldSeals(mint);
      await deps.store.pruneUnused(mint, held, at);
    })().catch(() => {});
    try {
      deps.keepAlive?.(work);
    } catch {
      // The host can't keep work alive after the answer: it runs as far as
      // the host lets it.
    }
  };
}
