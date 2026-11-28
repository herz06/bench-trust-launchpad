import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import { createLevelPruner, PRUNE_INTERVAL_MS } from "./trust-level-pruning";

/**
 * The pruning of a sale's unused levels after a deposit's prepare (the second
 * review's H-20): at most once per sale and instance in ten minutes, after
 * the answer, never failing the prepare.
 */

const mintOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

function pruner(
  options: {
    heldSeals?: (mint: Address) => Promise<ReadonlySet<string>>;
    pruneFails?: boolean;
    keepAliveThrows?: boolean;
  } = {}
) {
  const state = {
    now: 1_000_000,
    pruned: [] as Array<{ mint: Address; held: string[]; now?: number }>,
    kept: [] as Promise<unknown>[],
  };
  const prune = createLevelPruner({
    store: {
      pruneUnused: async (mint, held, now) => {
        if (options.pruneFails) throw new Error("the database is down");
        state.pruned.push({ mint, held: [...held], now });
        return 1;
      },
    },
    heldSeals: options.heldSeals ?? (async () => new Set(["ab".repeat(32)])),
    keepAlive: (work) => {
      if (options.keepAliveThrows) throw new Error("no after() here");
      state.kept.push(work);
    },
    now: () => state.now,
    lastPruned: new Map(),
  });
  return { prune, state };
}

describe("the pruning of a sale's unused levels", () => {
  test("runs after the answer, with the seals its tickets hold and the prepare's time", async () => {
    const { prune, state } = pruner();
    const mint = mintOf(1);
    expect(prune(mint)).toBeUndefined();
    expect(state.kept).toHaveLength(1);
    await Promise.all(state.kept);
    expect(state.pruned).toEqual([
      { mint, held: ["ab".repeat(32)], now: 1_000_000 },
    ]);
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

  test("a listing or a store that fails, or a host without after(), fails nothing and logs nothing", async () => {
    const failing = [
      pruner({
        heldSeals: () => Promise.reject(new Error("fetch failed: api-key")),
      }),
      pruner({ pruneFails: true }),
    ];
    for (const { prune, state } of failing) {
      expect(() => prune(mintOf(3))).not.toThrow();
      // The work kept alive ends without an error.
      expect(await Promise.all(state.kept)).toEqual([undefined]);
      expect(state.pruned).toEqual([]);
    }
    const hostless = pruner({ keepAliveThrows: true });
    expect(() => hostless.prune(mintOf(4))).not.toThrow();
  });
});
