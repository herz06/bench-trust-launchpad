import type { Address, Signature } from "@solana/kit";
import { payoutVaultsOf } from "../chain/payouts";
import type { ChainTransaction } from "../chain/transactions";
import {
  applyEffect,
  costOf,
  effectOf,
  NOTHING_HELD,
  UNTOLD,
  type CostState,
  type CostSubject,
  type TokenCost,
} from "./cost";
import type { CostStore, StoredCost } from "./cost-store";
import {
  HistoryStopped,
  listNewer,
  pacedReader,
  type HistoryEntry,
  type TokenHistoryReader,
} from "./history";

export type { TokenCost } from "./cost";

/**
 * What each Bench token a member holds cost them, worked out in their own
 * browser (docs/docs-index.md, step 9, part 8): the history of the
 * wallet's token accounts of each mint is read through the browser's RPC
 * (history.ts), replayed (cost.ts), and kept between visits (cost-store.ts),
 * so that a later visit reads only what is new.
 *
 * **Per token,** one after the other:
 * - **The accounts read:** the wallet's accounts of the mint the page read
 *   now, and those an earlier visit read (one closed since still has its
 *   history). What was kept goes on from where it stood only if it was read
 *   from the same pool and every account the page read now was among its
 *   own: an account it never read may hold history from before, so the
 *   replay starts again from nothing.
 * - **The lists:** each account's list, newer than its entry taken in
 *   before, or whole. A list that goes further back than 2,000 entries
 *   reaches further back than this load reads: "invested" can't be told. A
 *   list that reaches back into a slot taken in before (a node that lost
 *   track of the entry taken in) can't go on from what was kept: that is
 *   dropped, and the next visit reads anew.
 * - **One history:** the lists put together, the oldest first: a
 *   transaction on several of them once, each list's own order kept.
 *   Where two lists' next transactions lie in one slot and no list orders
 *   them, only their places in the block tell which ran first (a node
 *   gives them since Agave 4.0). Where the node doesn't give both, the
 *   order can't be told, and the average cost may hang on it: "invested"
 *   can't be told either. Lists that disagree on the order can't be put
 *   together.
 * - **The replay,** the oldest first: a transaction that failed is taken in
 *   without being fetched; every other one is fetched once.
 * - **What is kept** (cost-store.ts): the replay at the end of the last slot
 *   that was taken in whole and that the node says is finalized, with that
 *   slot and each account's newest entry taken in up to there. Kept also
 *   where the load ended early (the bounds, a transaction that couldn't be
 *   read, the site going quiet) or the end didn't add up to the balance (a
 *   trade that landed between the page's read and this one): that part of
 *   the history stays what it is. Not kept, and what was kept dropped,
 *   where the replay itself doesn't add up: a transaction may be missing
 *   from what a node listed, and only a reading from nothing again finds it.
 *
 * **Bounds:** at most 100 transactions fetched per token and 300 in all per
 * load, the oldest first, and 2,000 entries of each account's list. 100 is
 * some 50 buys and sales of one token, taken in on the first visit; a
 * longer history is taken in 100 a visit, kept as it goes, and "invested"
 * stays empty until it is whole. 300 is a load of about 75 seconds at the
 * pace the public devnet endpoint takes (history.ts), on a first visit
 * only. Past a bound, "invested" is null.
 *
 * **The site going quiet** (app/lib/quiet.ts) stops the load before its
 * next request: what was taken in is kept, the tokens finished are
 * answered, the others are left out, and the answer says it stopped.
 * `loadTokenCosts` never rejects: a token whose history can't be read, or
 * fails in any way, is answered with "invested" null.
 */

/** The most transactions fetched for one token in one load. */
export const COST_MOST_FETCHED_PER_TOKEN = 100;
/** The most transactions fetched in one load, for all tokens together. */
export const COST_MOST_FETCHED = 300;
/** The most entries of one account's list one load reads, newer than what was kept. */
export const COST_MOST_LISTED = 2_000;

export type CostInput = {
  wallet: Address;
  /** Bench's program (the payouts and the PaidOut event are its). */
  programId: Address;
  /** Each Bench token the wallet holds now, as the page read it a moment ago. */
  tokens: readonly {
    mint: Address;
    pool: Address;
    accounts: readonly Address[];
    amount: bigint;
  }[];
};

export type CostDeps = {
  /** The browser's RPC (history.ts: createTokenHistoryReader). */
  reader: TokenHistoryReader;
  /** What is kept between visits (cost-store.ts: browserCostStore); null to keep nothing. */
  store: CostStore | null;
  /** The site's quiet switch (app/lib/quiet.ts: isQuiet), asked before every request. */
  paused(): boolean;
  /** In milliseconds, for the spacing between requests. Default: the wall clock. */
  now?(): number;
  /** Waits `ms`. Default: a timer. */
  sleep?(ms: number): Promise<void>;
};

/** An entry of the one history, with the accounts whose lists hold it (by their place among the accounts read). */
type Merged = HistoryEntry & { lists: readonly number[] };

/**
 * The lists, each the oldest first, as one history, the oldest first (see
 * above); null where they can't be put together: an entry twice in one
 * list, a list out of order by slot, one entry with two slots or two
 * outcomes, two lists that disagree on the order, or two lists whose next
 * entries lie in one slot without the node's places in the block for them.
 */
export function mergeLists(
  lists: readonly (readonly HistoryEntry[])[]
): Merged[] | null {
  /** Each entry, and its place in each list that holds it. */
  const where = new Map<
    Signature,
    { entry: HistoryEntry; places: Map<number, number> }
  >();
  for (const [list, entries] of lists.entries())
    for (const [place, entry] of entries.entries()) {
      if (place > 0 && entries[place - 1].slot > entry.slot) return null;
      const found = where.get(entry.signature);
      if (!found) {
        where.set(entry.signature, { entry, places: new Map([[list, place]]) });
        continue;
      }
      if (
        found.places.has(list) ||
        found.entry.slot !== entry.slot ||
        found.entry.failed !== entry.failed
      )
        return null;
      found.places.set(list, place);
    }

  /** How far each list has been taken in. */
  const heads = lists.map(() => 0);
  const merged: Merged[] = [];
  while (merged.length < where.size) {
    /**
     * The entries that may come next: each is next on every list that
     * holds it. No list holds two of them, so no list orders them.
     */
    const ready = new Map<
      Signature,
      { entry: HistoryEntry; places: Map<number, number> }
    >();
    for (const [list, entries] of lists.entries()) {
      const head = entries[heads[list]];
      if (!head) continue;
      const found = where.get(head.signature)!;
      if ([...found.places].some(([other, at]) => heads[other] !== at))
        continue;
      ready.set(head.signature, found);
    }
    // Every list's next entry waits for another's: they disagree.
    if (ready.size === 0) return null;
    // What comes next lies in the earliest of their slots.
    const candidates = [...ready.values()];
    const slot = candidates.reduce(
      (earliest, { entry }) => (entry.slot < earliest ? entry.slot : earliest),
      candidates[0].entry.slot
    );
    const inSlot = candidates.filter(({ entry }) => entry.slot === slot);
    let next = inSlot[0];
    if (inSlot.length > 1) {
      // Only their places in the block tell which ran first: without them,
      // or with two in one place, it can't be told.
      const places = inSlot.map(({ entry }) => entry.index);
      if (
        places.some((index) => index === null) ||
        new Set(places).size !== places.length
      )
        return null;
      next = inSlot.reduce((a, b) => (a.entry.index! < b.entry.index! ? a : b));
    }
    for (const list of next.places.keys()) heads[list] += 1;
    merged.push({ ...next.entry, lists: [...next.places.keys()] });
  }
  return merged;
}

/** How far the fetches of one load have gone. */
type Budget = { fetched: number };

/** How a token's replay ended. */
type Ending =
  /** Every new transaction was taken in. */
  | "whole"
  /** It stopped early: a bound, a transaction that couldn't be read, the site going quiet. */
  | "short"
  /** It doesn't add up. */
  | "untold";

/** What one token cost (see above). Throws HistoryStopped where the site went quiet, after keeping what was taken in. */
async function loadOne(
  reader: TokenHistoryReader,
  store: CostStore | null,
  input: CostInput,
  token: CostInput["tokens"][number],
  budget: Budget
): Promise<TokenCost> {
  const found = sameToken(store?.get(token.mint) ?? null, token.pool);
  // What was kept goes on only where it read every account read now.
  const kept =
    found !== null &&
    token.accounts.every((account) => found.accounts.has(account))
      ? found
      : null;
  const addresses = [
    ...new Set([...token.accounts, ...(found ? found.accounts.keys() : [])]),
  ];
  /** The newest entry taken in of each account. */
  const newest = new Map<Address, Signature | null>(
    addresses.map((address) => [
      address,
      kept ? (kept.accounts.get(address) ?? null) : null,
    ])
  );

  const lists: HistoryEntry[][] = [];
  for (const address of addresses) {
    const list = await listNewer(
      reader,
      address,
      { until: newest.get(address) ?? null, after: kept ? kept.slot : null },
      COST_MOST_LISTED
    );
    if (list === "behind") {
      // A node that lost track of what was kept: read anew next time.
      store?.drop(token.mint);
      return UNTOLD;
    }
    if (typeof list === "string") return UNTOLD;
    lists.push(list);
  }
  const history = mergeLists(lists);
  if (!history) return UNTOLD;

  const { payoutVault } = await payoutVaultsOf(token.mint, input.programId);
  const subject: CostSubject = {
    wallet: input.wallet,
    mint: token.mint,
    pool: token.pool,
    programId: input.programId,
    payoutVault,
    accounts: token.accounts,
  };
  // What was kept is taken up as it was stored, its cost included: it was
  // worked out under the replay's rules of its time. Whenever those rules
  // change (cost.ts), COST_STORE_VERSION (cost-store.ts) must change too,
  // so that what was kept under the old ones is read anew: a kept replay
  // may already hold a transaction the new rules read otherwise, or
  // refuse.
  let state: CostState = kept ? kept.state : NOTHING_HELD;
  /** The replay to keep: at the end of a slot taken in whole, everything up to it final. */
  let keep: StoredCost | null = null;
  let final = true;
  let ending: Ending = "whole";
  let fetched = 0;
  try {
    for (const [at, entry] of history.entries()) {
      if (!entry.failed) {
        if (
          fetched >= COST_MOST_FETCHED_PER_TOKEN ||
          budget.fetched >= COST_MOST_FETCHED
        ) {
          ending = "short";
          break;
        }
        fetched += 1;
        budget.fetched += 1;
        let transaction: ChainTransaction | null;
        try {
          transaction = await reader.transaction(entry.signature);
        } catch (error) {
          if (error instanceof HistoryStopped) throw error;
          // The node didn't answer, or not with a transaction.
          ending = "short";
          break;
        }
        const effect =
          transaction &&
          transaction.signature === entry.signature &&
          transaction.slot === entry.slot
            ? effectOf(transaction, subject)
            : null;
        if (!effect) {
          ending = "short";
          break;
        }
        const next = applyEffect(state, effect);
        if (!next) {
          ending = "untold";
          break;
        }
        state = next;
      }
      for (const list of entry.lists)
        newest.set(addresses[list], entry.signature);
      final &&= entry.finalized;
      const slotEnds =
        at + 1 === history.length || history[at + 1].slot > entry.slot;
      if (final && slotEnds)
        keep = {
          pool: token.pool,
          slot: entry.slot,
          accounts: new Map(newest),
          state,
        };
    }
  } catch (error) {
    // The site went quiet: what was taken in stays taken in.
    if (keep) store?.set(token.mint, keep);
    throw error;
  }
  if (ending === "untold") {
    store?.drop(token.mint);
    return UNTOLD;
  }
  if (keep) store?.set(token.mint, keep);
  if (ending === "short") return UNTOLD;
  return costOf(state, { accounts: token.accounts, amount: token.amount });
}

/** What was kept, if it was kept of this token's pool: of another, it is none of this token's. */
function sameToken(kept: StoredCost | null, pool: Address): StoredCost | null {
  return kept !== null && kept.pool === pool ? kept : null;
}

const timer = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * What each token in `input` cost (see above). The tokens in the order
 * given; a mint given twice is answered once, from its first entry.
 */
export async function loadTokenCosts(
  deps: CostDeps,
  input: CostInput
): Promise<{ costs: ReadonlyMap<Address, TokenCost>; stopped: boolean }> {
  const reader = pacedReader(deps.reader, {
    paused: () => deps.paused(),
    now: () => (deps.now ?? Date.now)(),
    sleep: deps.sleep ?? timer,
  });
  const costs = new Map<Address, TokenCost>();
  const budget: Budget = { fetched: 0 };
  for (const token of input.tokens) {
    if (costs.has(token.mint)) continue;
    try {
      costs.set(
        token.mint,
        await loadOne(reader, deps.store, input, token, budget)
      );
    } catch (error) {
      if (error instanceof HistoryStopped) return { costs, stopped: true };
      costs.set(token.mint, UNTOLD);
    }
  }
  return { costs, stopped: false };
}
