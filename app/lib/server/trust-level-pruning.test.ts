import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import { createLevelPruner, PRUNE_INTERVAL_MS } from "./trust-level-pruning";
import { createMemoryTrustLevels, UNUSED_LEVEL_KEPT_MS } from "./trust-levels";
import { sealOf, toHex } from "../trusted-sale/seal";

/**
 * The pruning of a sale's unused levels after a deposit's prepare (the second
 * review's H-20): at most once per sale and instance in ten minutes, after
 * the answer, never failing the prepare; only where the tickets listed are
 * the sale's depositors (the verification round's R-H-13-V1 and N-16).
 */

const mintOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

type Listing = {
  seals: ReadonlySet<string>;
  tickets: number;
  depositors: number;
};

function pruner(
  options: {
    listing?: (mint: Address) => Promise<Listing>;
    pruneFails?: boolean;
    keepAliveThrows?: boolean;
    deleted?: number;
  } = {}
) {
  const state = {
    now: 1_000_000,
    pruned: [] as Array<{ mint: Address; held: string[] }>,
    kept: [] as Promise<unknown>[],
    lines: [] as string[],
  };
  const prune = createLevelPruner({
    store: {
      pruneUnused: async (mint, held) => {
        if (options.pruneFails) throw new Error("the database is down");
        state.pruned.push({ mint, held: [...held] });
        return options.deleted ?? 1;
      },
    },
    listing:
      options.listing ??
      (async () => ({
        seals: new Set(["ab".repeat(32)]),
        tickets: 1,
        depositors: 1,
      })),
    keepAlive: (work) => {
      if (options.keepAliveThrows) throw new Error("no after() here");
      state.kept.push(work);
    },
    log: (line) => state.lines.push(line),
    now: () => state.now,
    lastPruned: new Map(),
  });
  return { prune, state };
}

describe("the pruning of a sale's unused levels", () => {
  test("runs after the answer, with the seals its tickets hold; says how many it deleted, counts only", async () => {
    const { prune, state } = pruner({ deleted: 3 });
    const mint = mintOf(1);
    expect(prune(mint)).toBeUndefined();
    expect(state.kept).toHaveLength(1);
    await Promise.all(state.kept);
    expect(state.pruned).toEqual([{ mint, held: ["ab".repeat(32)] }]);
    expect(state.lines).toEqual([
      "[trust-levels] pruned 3 unused levels of a sale",
    ]);
  });

  test("a pruning that deletes nothing says nothing", async () => {
    const { prune, state } = pruner({ deleted: 0 });
    prune(mintOf(1));
    await Promise.all(state.kept);
    expect(state.pruned).toHaveLength(1);
    expect(state.lines).toEqual([]);
  });

  test("once per sale in ten minutes, per instance; another sale's isn't held up", async () => {
    const { prune, state } = pruner();
    prune(mintOf(1));
    prune(mintOf(1));
    prune(mintOf(2));
    state.now += PRUNE_INTERVAL_MS - 1;
    prune(mintOf(1));
    await Promise.all(state.kept);
    expect(state.pruned.map((run) => run.mint)).toEqual([mintOf(1), mintOf(2)]);
    state.now += 1;
    prune(mintOf(1));
    await Promise.all(state.kept);
    expect(state.pruned).toHaveLength(3);
    expect(PRUNE_INTERVAL_MS).toBe(600_000);
  });

  test("R-H-13-V1 and N-16 (a): a listing that isn't the sale's whole (fewer tickets than its depositors, an empty one, more, or a sale that can't be read) prunes nothing, and says so", async () => {
    for (const [tickets, depositors] of [
      [4, 5],
      [0, 5],
      [6, 5],
      [3, -1],
    ] as const) {
      const { prune, state } = pruner({
        listing: async () => ({ seals: new Set(), tickets, depositors }),
      });
      prune(mintOf(7));
      await Promise.all(state.kept);
      expect(state.pruned).toEqual([]);
      expect(state.lines).toEqual([
        `[trust-levels] pruning passed over: tickets listed ${tickets}, depositors ${depositors}`,
      ]);
    }
  });

  test("R-H-13-V1: a listing that leaves out a ticket holding SOL deletes nothing of a level a ticket holds, with the store's own rules", async () => {
    const store = createMemoryTrustLevels({ now: () => clock });
    let clock = 0;
    const mint = mintOf(9);
    const buyer = mintOf(10);
    const secret = new Uint8Array(32).fill(3);
    const seal = await sealOf(mint, buyer, 5_000_000n, secret);
    await store.store({ mint, seal, level: 5_000_000n, secret, typed: null });
    clock += UNUSED_LEVEL_KEPT_MS + 60_000;
    const lines: string[] = [];
    const kept: Promise<unknown>[] = [];
    const prune = createLevelPruner({
      store,
      // The RPC's listing leaves the ticket out; the sale counts one depositor.
      listing: async () => ({ seals: new Set(), tickets: 0, depositors: 1 }),
      keepAlive: (work) => kept.push(work),
      log: (line) => lines.push(line),
      now: () => clock,
      lastPruned: new Map(),
    });
    prune(mint);
    await Promise.all(kept);
    expect(store.rows.has(toHex(seal))).toBe(true);
    expect(lines).toEqual([
      "[trust-levels] pruning passed over: tickets listed 0, depositors 1",
    ]);
  });

  test("a listing or a store that fails, or a host without after(), fails nothing and logs nothing", async () => {
    const failing = [
      pruner({
        listing: () => Promise.reject(new Error("fetch failed: api-key")),
      }),
      pruner({ pruneFails: true }),
    ];
    for (const { prune, state } of failing) {
      expect(() => prune(mintOf(3))).not.toThrow();
      // The work kept alive ends without an error.
      expect(await Promise.all(state.kept)).toEqual([undefined]);
      expect(state.pruned).toEqual([]);
      expect(state.lines).toEqual([]);
    }
    const hostless = pruner({ keepAliveThrows: true });
    expect(() => hostless.prune(mintOf(4))).not.toThrow();
  });
});
