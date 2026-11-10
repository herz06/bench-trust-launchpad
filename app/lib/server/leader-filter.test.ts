import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  createLeaderFilter,
  LEADER_LOOKAHEAD_SLOTS,
  type LeaderRpc,
} from "./leader-filter";

/** A distinct, valid address from a seed byte (a validator's identity). */
const validator = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

/** A leader schedule: validator `leaderOf(slot)` leads `slot`. */
function schedule(leaderOf: (slot: bigint) => Address, now = 1_000n) {
  const calls: { start: bigint; limit: number }[] = [];
  let slots = 0;
  const rpc: LeaderRpc = {
    async slot() {
      slots += 1;
      return now;
    },
    async slotLeaders(start, limit) {
      calls.push({ start, limit });
      return Array.from({ length: limit }, (_, i) =>
        leaderOf(start + BigInt(i))
      );
    },
  };
  return { rpc, calls, slotCalls: () => slots };
}

/** Each validator leads four slots in a row, as on the cluster. */
const fourEach = (slot: bigint) => validator(Number(slot / 4n) % 200);

describe("the leader filter", () => {
  test("with nothing listed there is nothing to wait for, and the RPC isn't asked", async () => {
    const s = schedule(fourEach);
    const filter = createLeaderFilter({ rpc: s.rpc, blocklist: [] });
    expect(await filter.clear()).toBe(true);
    expect(s.slotCalls()).toBe(0);
    expect(s.calls).toHaveLength(0);
  });

  test("looks at the coming slots from the one being produced", async () => {
    const s = schedule(fourEach, 4_000n);
    const filter = createLeaderFilter({
      rpc: s.rpc,
      blocklist: [validator(199)],
    });
    expect(await filter.clear()).toBe(true);
    expect(s.calls).toEqual([{ start: 4_000n, limit: LEADER_LOOKAHEAD_SLOTS }]);
  });

  test("a listed validator leading any of them holds the pull back", async () => {
    // From slot 1,000: validators 50, 51 and 52 lead the next twelve slots.
    for (const listed of [50, 51, 52]) {
      const s = schedule(fourEach, 1_000n);
      const filter = createLeaderFilter({
        rpc: s.rpc,
        blocklist: [validator(7), validator(listed)],
      });
      expect(await filter.clear()).toBe(false);
    }
  });

  test("a listed validator that leads later doesn't", async () => {
    // Validator 53 leads slots 1,012 to 1,015: just past the twelve.
    const s = schedule(fourEach, 1_000n);
    const filter = createLeaderFilter({
      rpc: s.rpc,
      blocklist: [validator(53)],
    });
    expect(await filter.clear()).toBe(true);
    // One slot on, it comes into view.
    const next = schedule(fourEach, 1_001n);
    expect(
      await createLeaderFilter({
        rpc: next.rpc,
        blocklist: [validator(53)],
      }).clear()
    ).toBe(false);
  });

  test("the lookahead can be set", async () => {
    const s = schedule(fourEach, 1_000n);
    const filter = createLeaderFilter({
      rpc: s.rpc,
      blocklist: [validator(52)],
      lookaheadSlots: 8,
    });
    expect(await filter.clear()).toBe(true);
    expect(s.calls).toEqual([{ start: 1_000n, limit: 8 }]);
  });

  test("a schedule that doesn't cover the coming slots isn't clear", async () => {
    const rpc: LeaderRpc = {
      slot: async () => 1_000n,
      slotLeaders: async () => [validator(1), validator(1)],
    };
    const filter = createLeaderFilter({ rpc, blocklist: [validator(9)] });
    expect(await filter.clear()).toBe(false);
  });

  test("an RPC that doesn't answer is the caller's to handle", async () => {
    const rpc: LeaderRpc = {
      slot: async () => {
        throw new Error("no answer");
      },
      slotLeaders: async () => [],
    };
    const filter = createLeaderFilter({ rpc, blocklist: [validator(9)] });
    expect(filter.clear()).rejects.toThrow("no answer");
  });
});
