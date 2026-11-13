/**
 * Property tests of how a member's browser puts their tokens' history
 * together and keeps it between visits (load-costs.ts), over random
 * histories on the made-up chain (test-ledger.ts). What must hold
 * (load-costs.ts; docs/docs-index.md, step 9, part 8):
 * - the lists put together are the chain's order, each transaction once;
 *   where no list orders two transactions of one slot and the node doesn't
 *   give both places in the block, nothing is put together; lists out of
 *   order, with an entry twice, or that disagree, can't be put together;
 * - a load is the replay of every transaction of the accounts it reads,
 *   and a later visit that goes on from what was kept comes to the same as
 *   a reading from nothing;
 * - once the site is quiet, no request goes out, and a load taken up again
 *   comes to the same.
 * No network:
 *   bun test --conditions=react-server app/lib/portfolio/load-costs.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import fc from "fast-check";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { propertyOptions, propertyTimeout } from "../property-testing";
import {
  applyEffect,
  effectOf,
  NOTHING_HELD,
  replayCost,
  UNTOLD,
} from "./cost";
import { createCostStore, type CostStore } from "./cost-store";
import type { HistoryEntry } from "./history";
import { loadTokenCosts, mergeLists } from "./load-costs";
import {
  MINT,
  nodeOver,
  POOL,
  signatureOf,
  WALLET,
  type TestReader,
} from "./test-history";
import { ledgerOf, plansArb, type Ledger } from "./test-ledger";

/** Generated ledgers and transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

describe("the lists as one history (mergeLists)", () => {
  /** A chain's order of transactions, each on some of the lists, some without their place in the block. */
  const historyArb = fc
    .array(
      fc.record({
        sameSlot: fc.boolean(),
        lists: fc.uniqueArray(fc.integer({ min: 0, max: 3 }), {
          minLength: 1,
          maxLength: 4,
        }),
        hidden: fc.boolean(),
        failed: fc.boolean(),
      }),
      { minLength: 1, maxLength: 14 }
    )
    .map((specs) => {
      let slot = 1_000n;
      let index = 0;
      return specs.map((spec, n) => {
        if (n > 0 && !spec.sameSlot) {
          slot += 1n;
          index = 0;
        } else if (n > 0) index += 1;
        const entry: HistoryEntry = {
          signature: signatureOf(n),
          slot,
          blockTime: null,
          failed: spec.failed,
          finalized: true,
          index: spec.hidden ? null : index,
        };
        return { entry, lists: spec.lists };
      });
    });

  const listsOf = (history: { entry: HistoryEntry; lists: number[] }[]) =>
    [0, 1, 2, 3].map((list) =>
      history
        .filter((one) => one.lists.includes(list))
        .map(({ entry }) => entry)
    );

  test(
    "the chain's order, each once, or nothing; never nothing where every place in the block is known or every slot holds one",
    () => {
      fc.assert(
        fc.property(historyArb, (history) => {
          const merged = mergeLists(listsOf(history));
          const order = history.map(({ entry }) => entry.signature);
          if (merged) {
            expect(merged.map((entry) => entry.signature)).toEqual(order);
            // Each with the lists that hold it.
            merged.forEach((entry, at) =>
              expect([...entry.lists].sort()).toEqual(
                [...history[at].lists].sort()
              )
            );
          }
          const known = history.every(({ entry }) => entry.index !== null);
          const alone =
            new Set(history.map(({ entry }) => entry.slot)).size ===
            history.length;
          if (known || alone) expect(merged).not.toBeNull();
        }),
        propertyOptions(400)
      );
    },
    SLOW
  );

  test(
    "two transactions of one slot that no list orders, without both places in the block: nothing",
    () => {
      fc.assert(
        fc.property(historyArb, fc.nat(), (history, pick) => {
          // Two of one slot on lists of their own, one without its place.
          const lists = listsOf(history);
          const slot = 9_999n;
          const first = {
            signature: signatureOf(500),
            slot,
            blockTime: null,
            failed: false,
            finalized: true,
            index: null,
          };
          const second = {
            ...first,
            signature: signatureOf(501),
            index: pick % 3 === 0 ? null : 4,
          };
          expect(mergeLists([...lists, [first], [second]])).toBeNull();
        }),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "a list out of order, an entry twice in one list, an entry with two slots, or two lists that disagree: nothing",
    () => {
      fc.assert(
        fc.property(
          historyArb,
          fc.nat(),
          fc.constantFrom("swap", "twice", "slot", "disagree"),
          (history, pick, how) => {
            const lists = listsOf(history).filter((list) => list.length > 0);
            const list = lists[pick % lists.length];
            const at = pick % list.length;
            switch (how) {
              case "swap": {
                // Two entries of different slots in the wrong order.
                const later = list.findIndex(
                  (entry) => entry.slot > list[at].slot
                );
                if (later < 0) return;
                [list[at], list[later]] = [list[later], list[at]];
                break;
              }
              case "twice":
                list.splice(at, 0, list[at]);
                break;
              case "slot": {
                // Another list's copy of an entry that is on two lists says another slot.
                const other = lists.find(
                  (one) =>
                    one !== list &&
                    one.some((entry) => entry.signature === list[at].signature)
                );
                if (!other) return;
                const place = other.findIndex(
                  (entry) => entry.signature === list[at].signature
                );
                other[place] = {
                  ...other[place],
                  slot: other[place].slot + 1n,
                };
                // Kept in order where the list goes on in the same slot.
                if (
                  other
                    .slice(place + 1)
                    .some((entry) => entry.slot < other[place].slot)
                )
                  return;
                break;
              }
              case "disagree": {
                // Two entries of one slot, in one order on one list and the other order on another.
                const a = {
                  signature: signatureOf(600),
                  slot: 20_000n,
                  blockTime: null,
                  failed: false,
                  finalized: true,
                  index: null,
                };
                const b = { ...a, signature: signatureOf(601) };
                lists.push([a, b], [b, a]);
                break;
              }
            }
            expect(mergeLists(lists)).toBeNull();
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );
});

describe("what each token cost, kept between visits (loadTokenCosts)", () => {
  /** A storage over a map, as a browser's localStorage. */
  const newStore = (): CostStore => {
    const map = new Map<string, string>();
    return createCostStore(
      {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => void map.set(key, value),
      },
      "costs"
    );
  };

  async function visit(
    ledger: Ledger,
    store: CostStore | null,
    reader: TestReader,
    paused: () => boolean = () => false
  ) {
    const { accounts, amount } = ledger.now();
    let now = 0;
    return loadTokenCosts(
      {
        reader,
        store,
        paused,
        now: () => now,
        sleep: async (ms) => void (now += ms),
      },
      {
        wallet: WALLET,
        programId: BENCH_PROGRAM_ADDRESS,
        tokens: [{ mint: MINT, pool: POOL, accounts, amount }],
      }
    );
  }

  /** What a load reads: the accounts read now, and those whose lists were kept, if they were kept of this pool. */
  const readAddresses = (
    ledger: Ledger,
    store: CostStore | null
  ): Address[] => {
    const kept = store?.get(MINT);
    return [
      ...new Set([
        ...ledger.now().accounts,
        ...(kept && kept.pool === POOL ? kept.accounts.keys() : []),
      ]),
    ];
  };
  const replayOf = (ledger: Ledger, addresses: readonly Address[]) =>
    replayCost(
      ledger.chain.history(...addresses),
      ledger.subject(),
      ledger.now().amount
    );

  test(
    "a load is the replay of the accounts it reads; a later visit from what was kept comes to the same as one from nothing",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          plansArb(12),
          plansArb(8),
          fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
          async (first, second, pageCap) => {
            const ledger = ledgerOf(first);
            const store = newStore();
            const firstRead = readAddresses(ledger, store);
            const once = await visit(
              ledger,
              store,
              nodeOver(ledger.chain, { pageCap })
            );
            expect(once.stopped).toBe(false);
            expect(once.costs.get(MINT)).toEqual(replayOf(ledger, firstRead));
            // Time passes: what was landed is final now, and more happens, in
            // later slots (a slot is never added to once the chain has it).
            for (const { signature } of ledger.landed)
              ledger.chain.finalize(signature as Signature);
            ledger.chain.slot += 1n;
            for (const planned of second) ledger.play(planned);
            const secondRead = readAddresses(ledger, store);
            const again = await visit(
              ledger,
              store,
              nodeOver(ledger.chain, { pageCap })
            );
            expect(again.costs.get(MINT)).toEqual(replayOf(ledger, secondRead));
            // A visit from nothing reads the accounts read now, and agrees with its own replay.
            const fresh = await visit(
              ledger,
              null,
              nodeOver(ledger.chain, { pageCap })
            );
            expect(fresh.costs.get(MINT)).toEqual(
              replayOf(ledger, ledger.now().accounts)
            );
          }
        ),
        propertyOptions(80)
      );
    },
    SLOW
  );

  test(
    "what isn't final is never kept: once the chain has dropped it, a load comes to the chain's own replay",
    async () => {
      await fc.assert(
        fc.asyncProperty(plansArb(10), plansArb(4), async (settled, tail) => {
          // Steps the node calls final, then a tail it doesn't yet, which the
          // chain then drops: the same chain without the tail.
          const final = settled.map((planned) => ({
            ...planned,
            finalized: true,
          }));
          const pending = tail.map((planned) => ({
            ...planned,
            finalized: false,
          }));
          const before = ledgerOf([...final, ...pending]);
          const after = ledgerOf(final);
          const store = newStore();
          await visit(before, store, nodeOver(before.chain));
          const read = readAddresses(after, store);
          const again = await visit(after, store, nodeOver(after.chain));
          expect(again.costs.get(MINT)).toEqual(replayOf(after, read));
        }),
        propertyOptions(60)
      );
    },
    SLOW
  );

  test(
    "a load whose replay doesn't add up keeps nothing of the token, and the next reads it whole again",
    async () => {
      await fc.assert(
        fc.asyncProperty(plansArb(12), fc.nat(), async (plans, pick) => {
          const ledger = ledgerOf(plans);
          const store = newStore();
          const read = readAddresses(ledger, store);
          const all = ledger.chain.history(...read);
          if (all.length < 2) return;
          // Where the replay stops without `hidden`: at a transaction that
          // can't be read (it is kept up to there), or at one that doesn't
          // add up.
          const subject = ledger.subject();
          const stopsWithout = (hidden: (typeof all)[number]) => {
            let state = NOTHING_HELD;
            for (const transaction of all) {
              if (transaction === hidden || transaction.failed) continue;
              const effect = effectOf(transaction, subject);
              if (!effect) return "unread";
              const next = applyEffect(state, effect);
              if (!next) return "untold";
              state = next;
            }
            return "never";
          };
          // A node that leaves out of its lists one transaction without
          // which the replay doesn't add up (a buy before a sale of what it
          // brought, say), where the history has one.
          const untold = all.filter((t) => stopsWithout(t) === "untold");
          if (untold.length === 0) return;
          const hidden = untold[pick % untold.length];
          const once = await visit(
            ledger,
            store,
            nodeOver(ledger.chain, { hidden: new Set([hidden.signature]) })
          );
          expect(once.costs.get(MINT)).toEqual(UNTOLD);
          expect(store.get(MINT)).toBeNull();
          const again = await visit(ledger, store, nodeOver(ledger.chain));
          expect(again.costs.get(MINT)).toEqual(replayOf(ledger, read));
        }),
        propertyOptions(80)
      );
    },
    SLOW
  );

  test(
    "once the site is quiet no request goes out, and the load taken up again comes to the same",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          plansArb(12),
          fc.nat(40),
          async (plans, quietAfter) => {
            const ledger = ledgerOf(plans);
            const store = newStore();
            const read = readAddresses(ledger, store);
            const reader = nodeOver(ledger.chain);
            // The switch turns on once this many requests have gone out.
            const stopped = await visit(
              ledger,
              store,
              reader,
              () => reader.asked.length >= quietAfter
            );
            expect(reader.asked.length <= quietAfter).toBe(true);
            if (!stopped.stopped)
              expect(stopped.costs.get(MINT)).toEqual(replayOf(ledger, read));
            const resumed = await visit(ledger, store, nodeOver(ledger.chain));
            expect(resumed.costs.get(MINT)).toEqual(
              replayOf(ledger, readAddresses(ledger, null).concat(read))
            );
          }
        ),
        propertyOptions(80)
      );
    },
    SLOW
  );
});
