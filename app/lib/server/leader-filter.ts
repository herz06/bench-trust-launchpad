import "server-only";
import type { Address } from "@solana/kit";

/**
 * When a pull may be handed to Jito (docs/creator-withdrawal-model.md, Pull
 * without warning 5): not while a validator on Bench's list
 * (validator-blocklist.ts) is about to produce blocks.
 *
 * - A bundle reaches only validators that run Jito, and the one that
 *   produces the block sees the pull first. Which validator leads which slot
 *   is public: the leader schedule.
 * - A bundle is offered to the leaders of the next few slots. So the pull
 *   waits until none of the leaders of the coming `lookaheadSlots` slots is
 *   listed. A leader keeps the lead for four slots (about 1.6 seconds), so
 *   the wait is seconds at most.
 * - With nothing on the list there is nothing to wait for, and the RPC isn't
 *   asked at all.
 *
 * Nothing here logs, and an RPC error is passed on as it is: the caller keeps
 * its text out of every answer (the server's RPC URL may carry an API key).
 */

/** What the filter asks the server's RPC; tests replace it. */
export type LeaderRpc = {
  /** The slot being produced now, at "processed". */
  slot(): Promise<bigint>;
  /** The leader of each of `limit` slots from `start` on, by identity. */
  slotLeaders(start: bigint, limit: number): Promise<readonly Address[]>;
};

/**
 * The slots looked at: three leaders' worth (about 4.8 seconds), more than a
 * bundle waits for its turn.
 */
export const LEADER_LOOKAHEAD_SLOTS = 12;

export type LeaderFilter = {
  /** Whether no listed validator leads any of the coming slots. */
  clear(): Promise<boolean>;
};

export function createLeaderFilter(deps: {
  rpc: LeaderRpc;
  /** The listed validators' identities. */
  blocklist: Iterable<string>;
  lookaheadSlots?: number;
}): LeaderFilter {
  const blocked = new Set<string>(deps.blocklist);
  const lookahead = deps.lookaheadSlots ?? LEADER_LOOKAHEAD_SLOTS;
  return {
    async clear() {
      if (blocked.size === 0) return true;
      const slot = await deps.rpc.slot();
      const leaders = await deps.rpc.slotLeaders(slot, lookahead);
      // Fewer leaders than asked for (the schedule's end): not known to be clear.
      if (leaders.length < lookahead) return false;
      return !leaders.some((leader) => blocked.has(leader));
    },
  };
}
