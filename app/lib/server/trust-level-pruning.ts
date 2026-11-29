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
 *
 * Which seals the tickets hold comes from one listing of the RPC's. A
 * listing that leaves tickets out, without an error, would delete the
 * levels of orders that hold SOL: those orders could then never be revealed
 * by Bench (the verification round's R-H-13-V1 and N-16). So the pruning
 * runs only where the tickets listed are exactly the sale's depositors, as
 * its token state counts them, read after the listing; otherwise it is
 * passed over until the next prepare after the interval. Each pruning that
 * deletes, and each one passed over, says so in a line with counts only.
 */

/** One server instance prunes one sale's levels at most once in this long. */
export const PRUNE_INTERVAL_MS = 10 * 60_000;

export type LevelPrunerDependencies = {
  store: Pick<TrustLevelStore, "pruneUnused">;
  /**
   * `mint`'s sale as the chain has it: the seals its tickets that hold a
   * deposit hold, as lower-case hex (launch-chain.ts: listUnpaidTickets),
   * how many such tickets were listed, and the sale's depositors (its token
   * state's count of tickets holding more than 0), read after the listing;
   * a sale that can't be read counts -1.
   */
  listing(mint: Address): Promise<{
    seals: ReadonlySet<string>;
    tickets: number;
    depositors: number;
  }>;
  /** Where the lines go: `console.error` by default. */
  log?(line: string): void;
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
 * PRUNE_INTERVAL_MS per sale and server instance, after the answer, and
 * only where the listing is the sale's whole (see above). Never throws. Its
 * lines carry counts only, never a mint or a seal; the listing's and the
 * store's errors aren't logged (they may name the RPC's URL, which may
 * carry an API key). A pruning that fails is tried again by a prepare
 * after the interval.
 */
export function createLevelPruner(
  deps: LevelPrunerDependencies
): (mint: Address) => void {
  const now = deps.now ?? Date.now;
  const last = deps.lastPruned ?? pruned;
  const log = deps.log ?? ((line: string) => console.error(line));
  return (mint) => {
    const at = now();
    const before = last.get(mint);
    if (before !== undefined && at - before < PRUNE_INTERVAL_MS) return;
    last.set(mint, at);
    const work = (async () => {
      const listed = await deps.listing(mint);
      if (listed.tickets !== listed.depositors) {
        log(
          `[trust-levels] pruning passed over: tickets listed ${listed.tickets}, depositors ${listed.depositors}`
        );
        return;
      }
      const deleted = await deps.store.pruneUnused(mint, listed.seals);
      if (deleted > 0)
        log(
          `[trust-levels] pruned ${deleted} unused ${deleted === 1 ? "level" : "levels"} of a sale`
        );
    })().catch(() => {});
    try {
      deps.keepAlive?.(work);
    } catch {
      // The host can't keep work alive after the answer: it runs as far as
      // the host lets it.
    }
  };
}
