/**
 * Property tests of how an address's list is read in a member's browser
 * (history.ts: listNewer), against a node over random histories
 * (test-ledger.ts) that answers honestly, page by page and with fewer
 * entries than asked for, and against a node that answers anything. What
 * must hold (history.ts, An address's list):
 * - from an honest node: the entries newer than the one taken in before,
 *   the oldest first; "too-long" past what the caller allows; "behind"
 *   where an entry lies in a slot taken in whole before;
 * - from any node: a list that is oldest first by slot, holds each entry
 *   once, at most what the caller allows, nothing at or below the entry
 *   taken in or the slot taken in whole; or a refusal. And never more
 *   requests than entries allowed and one.
 * No network:
 *   bun test --conditions=react-server app/lib/portfolio/history.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import fc from "fast-check";
import { propertyOptions, propertyTimeout } from "../property-testing";
import {
  listNewer,
  type HistoryEntry,
  type TokenHistoryReader,
} from "./history";
import { addressOf, nodeOver, signatureOf } from "./test-history";
import { ledgerOf, plansArb } from "./test-ledger";

/** Generated ledgers and transactions take a while on a busy machine: each test gets this long. */
const SLOW = propertyTimeout(30_000);

describe("an address's list, newer than what was taken in (listNewer)", () => {
  test(
    "from an honest node: the newer entries, the oldest first, or too long, or behind, whatever its page size",
    () => {
      fc.assert(
        fc.asyncProperty(
          plansArb(14),
          fc.nat(),
          fc.nat(),
          fc.option(fc.integer({ min: 0, max: 3 }), { nil: null }),
          fc.integer({ min: 0, max: 30 }),
          fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
          async (plans, pickAccount, pickUntil, slotsBack, most, pageCap) => {
            const ledger = ledgerOf(plans);
            if (ledger.ever.length === 0) return;
            const address = ledger.ever[pickAccount % ledger.ever.length];
            const list = ledger.chain.lists.get(address) ?? [];
            // What an earlier visit took in: the newest entry of the list at
            // some point, and a slot at or before it that it took in whole.
            const at = list.length === 0 ? -1 : pickUntil % (list.length + 1);
            const until = at < 0 || at === list.length ? null : list[at];
            const after =
              until === null || slotsBack === null
                ? null
                : until.slot - BigInt(slotsBack);
            const newer = until === null ? list : list.slice(0, at);
            const fetched = newer.slice(0, most + 1);
            const expected =
              after !== null && fetched.some((entry) => entry.slot <= after)
                ? "behind"
                : newer.length > most
                  ? "too-long"
                  : [...newer].reverse();
            const reader = nodeOver(ledger.chain, { pageCap });
            const result = await listNewer(
              reader,
              address,
              { until: until?.signature ?? null, after },
              most
            );
            expect(result).toEqual(expected);
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "a node that gives more than asked for, or the same entries again: can't be read",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          plansArb(14),
          fc.nat(),
          fc.constantFrom("more", "again"),
          fc.integer({ min: 1, max: 4 }),
          async (plans, pick, how, pageCap) => {
            const ledger = ledgerOf(plans);
            if (ledger.ever.length === 0) return;
            const address = ledger.ever[pick % ledger.ever.length];
            const list = ledger.chain.lists.get(address) ?? [];
            if (list.length < 2) return;
            // A node that gives more than asked doesn't stop at a page size of its own.
            const honest = nodeOver(
              ledger.chain,
              how === "more" ? {} : { pageCap }
            );
            // "more": one entry more than asked for; "again": the first page, whatever is asked.
            const most = how === "more" ? pick % (list.length - 1) : 2_000;
            let first: readonly HistoryEntry[] | null = null;
            const reader: TokenHistoryReader = {
              async signatures(at, page) {
                if (how === "more")
                  return honest.signatures(at, {
                    ...page,
                    limit: page.limit + 1,
                  });
                first ??= await honest.signatures(at, page);
                return first;
              },
              transaction: async () => null,
            };
            expect(
              await listNewer(
                reader,
                address,
                { until: null, after: null },
                most
              )
            ).toBe("unreadable");
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "from any node: a refusal, or a list oldest first by slot, each entry once, within the bounds, and few requests",
    () => {
      const entryArb: fc.Arbitrary<HistoryEntry> = fc.record({
        signature: fc.integer({ min: 0, max: 40 }).map((n) => signatureOf(n)),
        slot: fc.bigInt({ min: 100n, max: 140n }),
        blockTime: fc.constant(null),
        failed: fc.boolean(),
        finalized: fc.boolean(),
        index: fc.option(fc.nat(10), { nil: null }),
      });
      fc.assert(
        fc.asyncProperty(
          fc.array(fc.array(entryArb, { maxLength: 6 }), { maxLength: 8 }),
          fc.option(fc.integer({ min: 0, max: 40 }), { nil: null }),
          fc.option(fc.bigInt({ min: 100n, max: 140n }), { nil: null }),
          fc.integer({ min: 0, max: 12 }),
          async (pages, untilAt, after, most) => {
            const until = untilAt === null ? null : signatureOf(untilAt);
            let asked = 0;
            // A node that answers its pages in turn, whatever it is asked, then nothing.
            const reader: TokenHistoryReader = {
              signatures: async () => pages[asked++] ?? [],
              transaction: async () => null,
            };
            const result = await listNewer(
              reader,
              addressOf(4, 1) as Address,
              { until, after },
              most
            );
            expect(asked <= most + 2).toBe(true);
            if (typeof result === "string") {
              expect(["too-long", "unreadable", "behind"]).toContain(result);
              return;
            }
            expect(result.length <= most).toBe(true);
            const seen = new Set<Signature>();
            result.forEach((entry, place) => {
              expect(seen.has(entry.signature)).toBe(false);
              seen.add(entry.signature);
              if (place > 0)
                expect(entry.slot >= result[place - 1].slot).toBe(true);
              expect(entry.signature).not.toBe(until);
              if (after !== null) expect(entry.slot > after).toBe(true);
            });
          }
        ),
        propertyOptions(300)
      );
    },
    SLOW
  );
});
