import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { UNTOLD } from "./cost";
import {
  COST_STORE_VERSION,
  createCostStore,
  type CostStore,
  type StorageLike,
} from "./cost-store";
import type { HistoryEntry, TokenHistoryReader } from "./history";
import {
  COST_MOST_FETCHED,
  COST_MOST_FETCHED_PER_TOKEN,
  COST_MOST_LISTED,
  loadTokenCosts,
  mergeLists,
  type CostInput,
} from "./load-costs";
import {
  ACCOUNT,
  addressOf,
  closeAccountRan,
  MINT,
  nodeOver,
  OTHER_POOL,
  own,
  POOL,
  SECOND_ACCOUNT,
  signatureOf,
  STRANGER,
  STRANGERS_ACCOUNT,
  TestChain,
  transferRan,
  WALLET,
  type TestReader,
} from "./test-history";

/**
 * load-costs.ts: a load over a made-up chain and a node that answers from
 * it (test-history.ts), with the real store over a map, and a clock that
 * only moves when the load waits. Every request the node answers is
 * written down, so a test says exactly what a load asks.
 */

// ---------------------------------------------------------------- the setting

/** A storage over a map. */
function memory() {
  const map = new Map<string, string>();
  const storage: StorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
  return { storage, map };
}

const newStore = () => createCostStore(memory().storage, "costs");

/** A token of the input: what the page read the accounts to hold now. */
function held(
  chain: TestChain,
  accounts: readonly Address[] = [ACCOUNT],
  mint: Address = MINT,
  pool: Address = POOL
): CostInput["tokens"][number] {
  return {
    mint,
    pool,
    accounts,
    amount: accounts.reduce((sum, account) => sum + chain.balance(account), 0n),
  };
}

/** One load, with a clock that moves only when it waits. */
async function load(
  reader: TokenHistoryReader,
  store: CostStore | null,
  tokens: CostInput["tokens"],
  paused: () => boolean = () => false
) {
  let now = 0;
  return loadTokenCosts(
    {
      reader,
      store,
      paused,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
    },
    { wallet: WALLET, programId: BENCH_PROGRAM_ADDRESS, tokens }
  );
}

/** The transactions a node was asked for, by the number they landed as. */
const fetched = (reader: TestReader) =>
  reader.asked.filter((request) => request.startsWith("tx "));
const listed = (reader: TestReader) =>
  reader.asked.filter((request) => request.startsWith("list "));

const buy = (chain: TestChain, lamports: bigint, tokens: bigint) =>
  chain.buy({ trader: WALLET, account: ACCOUNT, lamports, tokens });
const sell = (chain: TestChain, tokens: bigint) =>
  chain.sell({ trader: WALLET, account: ACCOUNT, lamports: 1n, tokens });

// ---------------------------------------------------------------- a first visit

describe("a first visit", () => {
  test("each list read to its end, the transactions fetched once, the oldest first, the failed ones never", async () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 300n); // #0
    chain.buy(
      { trader: WALLET, account: ACCOUNT, lamports: 9n, tokens: 9n },
      { failed: true }
    ); // #1
    sell(chain, 100n); // #2
    const node = nodeOver(chain);
    const { costs, stopped } = await load(node, newStore(), [held(chain)]);
    expect(stopped).toBe(false);
    expect(costs).toEqual(
      new Map([[MINT, { invested: 666n, received: false }]])
    );
    expect(node.asked).toEqual([
      "list ACCOUNT before=- until=- limit=1000",
      "list ACCOUNT before=#0 until=- limit=1000",
      "tx #0",
      "tx #2",
    ]);
  });

  test("several tokens: each answered, in the order given; a mint given twice once", async () => {
    const chain = new TestChain();
    const other = addressOf(1, 3);
    const otherAccount = addressOf(4, 7);
    buy(chain, 50n, 10n);
    chain.buy({
      trader: WALLET,
      account: otherAccount,
      lamports: 70n,
      tokens: 7n,
      mint: other,
    });
    const node = nodeOver(chain);
    const first = held(chain);
    const { costs } = await load(node, null, [
      first,
      held(chain, [otherAccount], other),
      { ...first, amount: 1n },
    ]);
    expect([...costs]).toEqual([
      [MINT, { invested: 50n, received: false }],
      [other, { invested: 70n, received: false }],
    ]);
  });

  test("no store: everything is read each time, and answered the same", async () => {
    const chain = new TestChain();
    buy(chain, 50n, 10n);
    const node = nodeOver(chain);
    await load(node, null, [held(chain)]);
    await load(node, null, [held(chain)]);
    expect(fetched(node)).toEqual(["tx #0", "tx #0"]);
  });

  test("a node that gives fewer entries than asked for: only an empty page ends a list", async () => {
    const chain = new TestChain();
    for (let n = 0; n < 5; n++) buy(chain, 10n, 10n);
    const node = nodeOver(chain, { pageCap: 2 });
    const { costs } = await load(node, null, [held(chain)]);
    expect(costs.get(MINT)).toEqual({ invested: 50n, received: false });
    expect(listed(node)).toEqual([
      "list ACCOUNT before=- until=- limit=1000",
      "list ACCOUNT before=#3 until=- limit=1000",
      "list ACCOUNT before=#1 until=- limit=1000",
      "list ACCOUNT before=#0 until=- limit=1000",
    ]);
  });

  test("a page boundary in the signatures: 1,000 entries a request, the failed ones among them never fetched", async () => {
    const chain = new TestChain();
    buy(chain, 77n, 5n); // #0, the oldest
    for (let n = 0; n < 1_499; n++)
      chain.land({
        payer: STRANGER,
        instructions: [],
        names: [ACCOUNT],
        failed: true,
      });
    const node = nodeOver(chain);
    const { costs } = await load(node, null, [held(chain)]);
    expect(costs.get(MINT)).toEqual({ invested: 77n, received: false });
    expect(listed(node)).toEqual([
      "list ACCOUNT before=- until=- limit=1000",
      "list ACCOUNT before=#500 until=- limit=1000",
      "list ACCOUNT before=#0 until=- limit=501",
    ]);
    expect(fetched(node)).toEqual(["tx #0"]);
  });
});

// ---------------------------------------------------------------- what is kept

describe("what is kept between visits", () => {
  test("a second visit asks only for what is newer than what was taken in, and fetches only that", async () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 300n); // #0
    sell(chain, 100n); // #1
    const store = newStore();
    const first = nodeOver(chain);
    await load(first, store, [held(chain)]);
    expect(store.get(MINT)).toMatchObject({
      pool: POOL,
      accounts: new Map([[ACCOUNT, signatureOf(1)]]),
      state: { quantity: 200n, cost: 666n, received: false },
    });

    buy(chain, 334n, 100n); // #2
    const second = nodeOver(chain);
    const { costs } = await load(second, store, [held(chain)]);
    expect(costs.get(MINT)).toEqual({ invested: 1_000n, received: false });
    expect(second.asked).toEqual([
      "list ACCOUNT before=- until=#1 limit=1000",
      "list ACCOUNT before=#2 until=#1 limit=1000",
      "tx #2",
    ]);

    // Nothing new: one request, nothing fetched.
    const third = nodeOver(chain);
    expect((await load(third, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 1_000n,
      received: false,
    });
    expect(third.asked).toEqual(["list ACCOUNT before=- until=#2 limit=1000"]);
  });

  test("what the node doesn't say is finalized isn't kept: the next visit fetches it again", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n); // #0
    const late = buy(chain, 20n, 10n); // #1
    chain.lists.forEach((list) =>
      list.forEach((entry, at) => {
        if (entry.signature === late) list[at] = { ...entry, finalized: false };
      })
    );
    const store = newStore();
    const first = nodeOver(chain);
    expect((await load(first, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 30n,
      received: false,
    });
    expect(store.get(MINT)!.accounts.get(ACCOUNT)).toBe(signatureOf(0));
    expect(store.get(MINT)!.state.quantity).toBe(10n);

    chain.finalize(late);
    const second = nodeOver(chain);
    await load(second, store, [held(chain)]);
    expect(fetched(second)).toEqual(["tx #1"]);
    expect(store.get(MINT)!.accounts.get(ACCOUNT)).toBe(late);
  });

  test("a slot taken in only in part isn't kept: the replay is kept up to the slot before", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n); // #0
    const slot = chain.slot + 1n;
    buy(chain, 20n, 10n); // #1, in `slot`
    const unserved = chain.buy(
      { trader: WALLET, account: ACCOUNT, lamports: 30n, tokens: 10n },
      { slot }
    ); // #2, in the same slot
    const store = newStore();
    const first = nodeOver(chain, { unserved: new Set([unserved]) });
    expect((await load(first, store, [held(chain)])).costs.get(MINT)).toEqual(
      UNTOLD
    );
    expect(store.get(MINT)).toMatchObject({
      accounts: new Map([[ACCOUNT, signatureOf(0)]]),
      state: { quantity: 10n, cost: 10n },
    });
    const second = nodeOver(chain);
    expect((await load(second, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 60n,
      received: false,
    });
    expect(fetched(second)).toEqual(["tx #1", "tx #2"]);
  });

  test("an account the page reads now that wasn't read before: the replay starts again from nothing, over both", async () => {
    const chain = new TestChain();
    buy(chain, 100n, 100n); // #0
    const store = newStore();
    await load(nodeOver(chain), store, [held(chain)]);
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 40n, { create: WALLET }); // #1
    const second = nodeOver(chain);
    const { costs } = await load(second, store, [
      held(chain, [ACCOUNT, SECOND_ACCOUNT]),
    ]);
    expect(costs.get(MINT)).toEqual({ invested: 100n, received: false });
    expect(listed(second)).toEqual([
      "list ACCOUNT before=- until=- limit=1000",
      "list ACCOUNT before=#0 until=- limit=1000",
      "list SECOND_ACCOUNT before=- until=- limit=1000",
      "list SECOND_ACCOUNT before=#1 until=- limit=1000",
    ]);
    // The transaction on both lists is fetched once.
    expect(fetched(second)).toEqual(["tx #0", "tx #1"]);
    expect([...store.get(MINT)!.accounts]).toEqual([
      [ACCOUNT, signatureOf(1)],
      [SECOND_ACCOUNT, signatureOf(1)],
    ]);
  });

  test("an account read before and closed since is still read: its history goes on", async () => {
    const chain = new TestChain();
    buy(chain, 100n, 100n); // #0
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 40n, { create: WALLET }); // #1
    const store = newStore();
    await load(nodeOver(chain), store, [
      held(chain, [ACCOUNT, SECOND_ACCOUNT]),
    ]);
    // The second account's tokens go back, and it is closed.
    chain.land({
      payer: WALLET,
      instructions: own(
        transferRan(SECOND_ACCOUNT, ACCOUNT, 40n, WALLET),
        closeAccountRan(SECOND_ACCOUNT, WALLET)
      ),
      moves: [
        { kind: "move", from: SECOND_ACCOUNT, to: ACCOUNT, amount: 40n },
        { kind: "close", account: SECOND_ACCOUNT },
      ],
    }); // #2
    const second = nodeOver(chain);
    const { costs } = await load(second, store, [held(chain)]);
    expect(costs.get(MINT)).toEqual({ invested: 100n, received: false });
    expect(listed(second)).toContain(
      "list SECOND_ACCOUNT before=- until=#1 limit=1000"
    );
  });

  test("what was kept of another pool is none of this token's", async () => {
    const chain = new TestChain();
    buy(chain, 100n, 100n);
    const store = newStore();
    await load(nodeOver(chain), store, [
      held(chain, [ACCOUNT], MINT, OTHER_POOL),
    ]);
    // Read with the other pool, the buy was no buy of it.
    expect(store.get(MINT)!.state).toMatchObject({ cost: 0n, received: true });
    const second = nodeOver(chain);
    expect((await load(second, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 100n,
      received: false,
    });
    expect(fetched(second)).toEqual(["tx #0"]);
  });

  test("a history that doesn't add up: nothing guessed, and what was kept is dropped, so the next visit reads anew", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n); // #0
    const store = newStore();
    await load(nodeOver(chain), store, [held(chain)]);
    const lost = buy(chain, 20n, 10n); // #1
    buy(chain, 30n, 10n); // #2
    // A node whose list lost #1: #2's account didn't hold what the replay says.
    const flaky = nodeOver(chain, { hidden: new Set([lost]) });
    expect((await load(flaky, store, [held(chain)])).costs.get(MINT)).toEqual(
      UNTOLD
    );
    expect(store.get(MINT)).toBeNull();
    const next = nodeOver(chain);
    expect((await load(next, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 60n,
      received: false,
    });
    expect(fetched(next)).toEqual(["tx #0", "tx #1", "tx #2"]);
  });

  test("the end doesn't add up to what the page read (a trade between the two reads): nothing guessed, and what was taken in kept", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const store = newStore();
    const { costs } = await load(nodeOver(chain), store, [
      { ...held(chain), amount: 11n },
    ]);
    expect(costs.get(MINT)).toEqual(UNTOLD);
    expect(store.get(MINT)!.state.quantity).toBe(10n);
  });

  test("a node that lost track of what was kept lists past it: nothing guessed, and what was kept is dropped", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n); // #0
    buy(chain, 10n, 10n); // #1
    const store = newStore();
    await load(nodeOver(chain), store, [held(chain)]);
    buy(chain, 10n, 10n); // #2
    const lost = nodeOver(chain, {
      ignoresUntil: true,
      hidden: new Set([signatureOf(1)]),
    });
    expect((await load(lost, store, [held(chain)])).costs.get(MINT)).toEqual(
      UNTOLD
    );
    expect(store.get(MINT)).toBeNull();
    expect(fetched(lost)).toEqual([]);
  });

  test("a node that gives the entry taken in although it was asked for what is newer: the list ends there", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n); // #0
    const store = newStore();
    await load(nodeOver(chain), store, [held(chain)]);
    buy(chain, 5n, 10n); // #1
    const loose = nodeOver(chain, { ignoresUntil: true });
    expect((await load(loose, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 15n,
      received: false,
    });
    expect(fetched(loose)).toEqual(["tx #1"]);
  });

  test("a store that throws, though a store never should: the load doesn't reject, and the token can't be told", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const throwing: CostStore = {
      get: () => {
        throw new Error("broken");
      },
      set: () => {
        throw new Error("broken");
      },
      drop: () => {
        throw new Error("broken");
      },
    };
    expect(
      (await load(nodeOver(chain), throwing, [held(chain)])).costs.get(MINT)
    ).toEqual(UNTOLD);
  });
});

// ---------------------------------------------------------------- the bounds

describe("the bounds", () => {
  test("100 transactions a token, 300 a load, 2,000 entries of a list", () => {
    expect(COST_MOST_FETCHED_PER_TOKEN).toBe(100);
    expect(COST_MOST_FETCHED).toBe(300);
    expect(COST_MOST_LISTED).toBe(2_000);
  });

  test("a token with more new transactions than a load fetches: the oldest 100 taken in and kept, the rest with the next visit", async () => {
    const chain = new TestChain();
    for (let n = 0; n < 130; n++) buy(chain, 1n, 1n);
    const store = newStore();
    const first = nodeOver(chain);
    expect((await load(first, store, [held(chain)])).costs.get(MINT)).toEqual(
      UNTOLD
    );
    expect(fetched(first)).toHaveLength(100);
    expect(fetched(first)[0]).toBe("tx #0");
    expect(fetched(first)[99]).toBe("tx #99");
    expect(store.get(MINT)!.state.quantity).toBe(100n);
    const second = nodeOver(chain);
    expect((await load(second, store, [held(chain)])).costs.get(MINT)).toEqual({
      invested: 130n,
      received: false,
    });
    expect(fetched(second)).toHaveLength(30);
  });

  test("300 transactions a load in all: the tokens past it are answered with nothing, and taken in at the next visit", async () => {
    const chain = new TestChain();
    const mints = [0, 1, 2, 3].map((n) => addressOf(1, 20 + n));
    const accounts = [0, 1, 2, 3].map((n) => addressOf(4, 20 + n));
    for (const [k, mint] of mints.entries())
      for (let n = 0; n < 80; n++)
        chain.buy({
          trader: WALLET,
          account: accounts[k],
          lamports: 2n,
          tokens: 1n,
          mint,
        });
    const tokens = mints.map((mint, k) => held(chain, [accounts[k]], mint));
    const store = newStore();
    const first = nodeOver(chain);
    const { costs } = await load(first, store, tokens);
    expect(fetched(first)).toHaveLength(300);
    expect([...costs.values()]).toEqual([
      { invested: 160n, received: false },
      { invested: 160n, received: false },
      { invested: 160n, received: false },
      UNTOLD,
    ]);
    const second = nodeOver(chain);
    expect([...(await load(second, store, tokens)).costs.values()]).toEqual(
      Array(4).fill({ invested: 160n, received: false })
    );
    expect(fetched(second)).toHaveLength(20);
  });

  test("one of two accounts' lists too long: nothing, though what the other's list holds would add up", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 5n, { create: WALLET });
    for (let n = 0; n < 2_001; n++)
      chain.land({
        payer: STRANGER,
        instructions: [],
        names: [SECOND_ACCOUNT],
        failed: true,
      });
    const node = nodeOver(chain);
    expect(
      (
        await load(node, null, [held(chain, [ACCOUNT, SECOND_ACCOUNT])])
      ).costs.get(MINT)
    ).toEqual(UNTOLD);
  });

  test("a list with more than 2,000 entries newer than what was kept reaches further back than a load reads: nothing", async () => {
    const chain = new TestChain();
    buy(chain, 1n, 1n);
    for (let n = 0; n < 2_000; n++)
      chain.land({
        payer: STRANGER,
        instructions: [],
        names: [ACCOUNT],
        failed: true,
      });
    const node = nodeOver(chain);
    expect(
      (await load(node, newStore(), [held(chain)])).costs.get(MINT)
    ).toEqual(UNTOLD);
    expect(listed(node)).toEqual([
      "list ACCOUNT before=- until=- limit=1000",
      "list ACCOUNT before=#1001 until=- limit=1000",
      "list ACCOUNT before=#1 until=- limit=1",
    ]);
    expect(fetched(node)).toEqual([]);
  });
});

// ---------------------------------------------------------------- the quiet

describe("when the site goes quiet", () => {
  test("quiet from the start: nothing is asked at all, and the load says it stopped", async () => {
    const chain = new TestChain();
    buy(chain, 1n, 1n);
    const node = nodeOver(chain);
    const { costs, stopped } = await load(
      node,
      newStore(),
      [held(chain)],
      () => true
    );
    expect(stopped).toBe(true);
    expect(costs.size).toBe(0);
    expect(node.asked).toEqual([]);
  });

  test("a pause between two requests: nothing more is asked, the tokens finished are answered, the others left out, and what was taken in kept", async () => {
    const chain = new TestChain();
    const other = addressOf(1, 30);
    const otherAccount = addressOf(4, 30);
    buy(chain, 10n, 10n); // #0
    for (let n = 0; n < 3; n++)
      chain.buy({
        trader: WALLET,
        account: otherAccount,
        lamports: 5n,
        tokens: 5n,
        mint: other,
      }); // #1 to #3
    const node = nodeOver(chain);
    let quiet = false;
    const store = newStore();
    const { costs, stopped } = await load(
      node,
      store,
      [held(chain), held(chain, [otherAccount], other)],
      () => {
        // Quiet from the moment the second token's second transaction was fetched.
        quiet ||= node.asked.at(-1) === "tx #2";
        return quiet;
      }
    );
    expect(stopped).toBe(true);
    expect([...costs]).toEqual([[MINT, { invested: 10n, received: false }]]);
    expect(fetched(node)).toEqual(["tx #0", "tx #1", "tx #2"]);
    // What the second token took in is kept: the next visit reads on from there.
    expect(store.get(other)!.state.quantity).toBe(10n);
    const next = nodeOver(chain);
    expect(
      (await load(next, store, [held(chain, [otherAccount], other)])).costs.get(
        other
      )
    ).toEqual({ invested: 15n, received: false });
    expect(fetched(next)).toEqual(["tx #3"]);
  });
});

// ---------------------------------------------------------------- what goes wrong

describe("what goes wrong", () => {
  test("a list the node fails: that token can't be told, and the next token is answered", async () => {
    const chain = new TestChain();
    const other = addressOf(1, 40);
    const otherAccount = addressOf(4, 40);
    buy(chain, 10n, 10n);
    chain.buy({
      trader: WALLET,
      account: otherAccount,
      lamports: 7n,
      tokens: 7n,
      mint: other,
    });
    const node = nodeOver(chain, {
      fails: (request) =>
        request.startsWith("list ACCOUNT") ? new Error("down") : undefined,
    });
    const { costs, stopped } = await load(node, null, [
      held(chain),
      held(chain, [otherAccount], other),
    ]);
    expect(stopped).toBe(false);
    expect([...costs]).toEqual([
      [MINT, UNTOLD],
      [other, { invested: 7n, received: false }],
    ]);
  });

  test("a transaction the node doesn't serve, or fails: nothing guessed, and what came before kept", async () => {
    for (const how of ["unserved", "fails"] as const) {
      const chain = new TestChain();
      buy(chain, 10n, 10n); // #0
      const missing = buy(chain, 20n, 10n); // #1
      const store = newStore();
      const node = nodeOver(chain, {
        unserved: how === "unserved" ? new Set([missing]) : undefined,
        fails: (request) =>
          how === "fails" && request === "tx #1"
            ? new Error("down")
            : undefined,
      });
      expect((await load(node, store, [held(chain)])).costs.get(MINT)).toEqual(
        UNTOLD
      );
      expect(store.get(MINT)!.accounts.get(ACCOUNT)).toBe(signatureOf(0));
    }
  });

  test("a transaction the node doesn't serve, even one that moved nothing of the wallet's: nothing guessed", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const idle = chain.land({
      payer: STRANGER,
      instructions: [],
      names: [ACCOUNT],
    });
    const node = nodeOver(chain, { unserved: new Set([idle]) });
    expect((await load(node, null, [held(chain)])).costs.get(MINT)).toEqual(
      UNTOLD
    );
    expect(
      (await load(nodeOver(chain), null, [held(chain)])).costs.get(MINT)
    ).toEqual({
      invested: 10n,
      received: false,
    });
  });

  test("a transaction served for another slot than the list's, or under another signature: not taken in", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const base = nodeOver(chain);
    for (const change of [
      (found: Awaited<ReturnType<TokenHistoryReader["transaction"]>>) =>
        found && { ...found, slot: found.slot + 1n },
      (found: Awaited<ReturnType<TokenHistoryReader["transaction"]>>) =>
        found && { ...found, signature: signatureOf(77) },
    ]) {
      const odd: TokenHistoryReader = {
        signatures: base.signatures,
        transaction: async (signature) =>
          change(await base.transaction(signature)),
      };
      expect((await load(odd, null, [held(chain)])).costs.get(MINT)).toEqual(
        UNTOLD
      );
    }
  });

  test("two accounts, and a transaction on each in one slot: with the places in the block, the order they ran; without them, nothing", async () => {
    // The review's probe: 100 for 100 in each account; then, in one slot, a
    // buy of 100 for 1,000 into the second, and a sale of 100 out of the
    // first. In that order: 200 for 200, 300 for 1,200, 200 for 800. The
    // other way round it would be 100 for 100, then 200 for 1,100.
    const chain = new TestChain();
    buy(chain, 100n, 100n);
    chain.buy({
      trader: WALLET,
      account: SECOND_ACCOUNT,
      lamports: 100n,
      tokens: 100n,
    });
    const slot = (chain.slot += 1n);
    chain.buy(
      {
        trader: WALLET,
        account: SECOND_ACCOUNT,
        lamports: 1_000n,
        tokens: 100n,
      },
      { slot }
    );
    chain.sell(
      { trader: WALLET, account: ACCOUNT, lamports: 1n, tokens: 100n },
      { slot }
    );
    const both = [held(chain, [ACCOUNT, SECOND_ACCOUNT])];
    expect((await load(nodeOver(chain), null, both)).costs.get(MINT)).toEqual({
      invested: 800n,
      received: false,
    });
    // A node before Agave 4.0 gives no places.
    const node = nodeOver(chain);
    const placeless: TokenHistoryReader = {
      signatures: async (address, page) =>
        (await node.signatures(address, page)).map((entry) => ({
          ...entry,
          index: null,
        })),
      transaction: (signature) => node.transaction(signature),
    };
    expect((await load(placeless, null, both)).costs.get(MINT)).toEqual(UNTOLD);
    // In different slots it needs none.
    const apart = new TestChain();
    buy(apart, 100n, 100n);
    apart.buy({
      trader: WALLET,
      account: SECOND_ACCOUNT,
      lamports: 100n,
      tokens: 100n,
    });
    apart.buy({
      trader: WALLET,
      account: SECOND_ACCOUNT,
      lamports: 1_000n,
      tokens: 100n,
    });
    sell(apart, 100n);
    const apartNode = nodeOver(apart);
    const apartPlaceless: TokenHistoryReader = {
      signatures: async (address, page) =>
        (await apartNode.signatures(address, page)).map((entry) => ({
          ...entry,
          index: null,
        })),
      transaction: (signature) => apartNode.transaction(signature),
    };
    expect(
      (
        await load(apartPlaceless, null, [
          held(apart, [ACCOUNT, SECOND_ACCOUNT]),
        ])
      ).costs.get(MINT)
    ).toEqual({ invested: 800n, received: false });
  });

  test("lists that can't be put together: nothing guessed", async () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const base = nodeOver(chain);
    const twice: TokenHistoryReader = {
      ...base,
      async signatures(address, page) {
        const found = await base.signatures(address, page);
        // The second account's list names the first's transaction in another slot.
        return address === SECOND_ACCOUNT && page.before === null
          ? (await base.signatures(ACCOUNT, page)).map((entry) => ({
              ...entry,
              slot: entry.slot + 5n,
            }))
          : found;
      },
    };
    expect(
      (
        await load(twice, null, [held(chain, [ACCOUNT, SECOND_ACCOUNT])])
      ).costs.get(MINT)
    ).toEqual(UNTOLD);
    // Not even where the page reads that nothing is held.
    expect(
      (
        await load(twice, null, [
          { ...held(chain, [ACCOUNT, SECOND_ACCOUNT]), amount: 0n },
        ])
      ).costs.get(MINT)
    ).toEqual(UNTOLD);
  });

  test("tokens sent in by someone else: invested is what was paid, and the position is marked", async () => {
    const chain = new TestChain();
    chain.buy({
      trader: STRANGER,
      account: STRANGERS_ACCOUNT,
      lamports: 1n,
      tokens: 50n,
    });
    buy(chain, 30n, 10n);
    chain.transfer(STRANGERS_ACCOUNT, ACCOUNT, 50n);
    expect(
      (await load(nodeOver(chain), null, [held(chain)])).costs.get(MINT)
    ).toEqual({
      invested: 30n,
      received: true,
    });
  });
});

// ---------------------------------------------------------------- one history from several lists

describe("several lists as one history", () => {
  const entry = (
    n: number,
    slot: bigint,
    more: Partial<HistoryEntry> = {}
  ): HistoryEntry => ({
    signature: signatureOf(n),
    slot,
    blockTime: null,
    failed: false,
    finalized: true,
    index: null,
    ...more,
  });
  /** Each entry of the one history by its number, with the lists it is on; null where there is none. */
  const order = (lists: HistoryEntry[][]) => {
    const numbers = new Map(
      Array.from({ length: 10 }, (_, n) => [signatureOf(n), n])
    );
    return (
      mergeLists(lists)?.map(({ signature, lists: on }) => [
        numbers.get(signature),
        on,
      ]) ?? null
    );
  };

  test("by slot; a transaction on several lists once, with every list it is on", () => {
    expect(
      order([
        [entry(1, 1n), entry(3, 3n), entry(5, 5n)],
        [entry(2, 2n), entry(3, 3n), entry(4, 4n)],
      ])
    ).toEqual([
      [1, [0]],
      [2, [1]],
      [3, [0, 1]],
      [4, [1]],
      [5, [0]],
    ]);
  });

  test("one slot on one list: the list's own order", () => {
    expect(order([[entry(1, 7n), entry(2, 7n), entry(3, 7n)]])).toEqual([
      [1, [0]],
      [2, [0]],
      [3, [0]],
    ]);
  });

  test("one slot on several lists: the places in the block where the node gives them, and nothing where it doesn't", () => {
    // With the places: 3 ran first, and 2 last.
    expect(
      order([
        [entry(1, 7n, { index: 4 }), entry(2, 7n, { index: 9 })],
        [entry(3, 7n, { index: 1 })],
      ])
    ).toEqual([
      [3, [1]],
      [1, [0]],
      [2, [0]],
    ]);
    // Without them, which ran first can't be told: neither list orders 1
    // and 3. Nor where only one of them has its place, or two have the same.
    for (const [first, second] of [
      [null, null],
      [4, null],
      [null, 1],
      [3, 3],
    ])
      expect(
        order([
          [entry(1, 7n, { index: first }), entry(2, 7n)],
          [entry(3, 7n, { index: second })],
        ])
      ).toBeNull();
  });

  test("a transaction on both lists waits for what each list has before it; where that orders everything, no place is needed", () => {
    // 1 before 9 on the first list, 3 after 9 on the second: one order.
    expect(
      order([
        [entry(1, 7n), entry(9, 7n)],
        [entry(9, 7n), entry(3, 7n)],
      ])
    ).toEqual([
      [1, [0]],
      [9, [0, 1]],
      [3, [1]],
    ]);
    // 1 and 2 both before 9, on different lists: their order can't be told
    // without their places, and is theirs with them.
    expect(
      order([
        [entry(1, 7n), entry(9, 7n)],
        [entry(2, 7n), entry(9, 7n), entry(3, 7n)],
      ])
    ).toBeNull();
    expect(
      order([
        [entry(1, 7n, { index: 5 }), entry(9, 7n, { index: 6 })],
        [
          entry(2, 7n, { index: 2 }),
          entry(9, 7n, { index: 6 }),
          entry(3, 7n, { index: 8 }),
        ],
      ])
    ).toEqual([
      [2, [1]],
      [1, [0]],
      [9, [0, 1]],
      [3, [1]],
    ]);
  });

  test("lists whose next entries lie in different slots: by slot, and no places needed; where two meet in one slot, there they are", () => {
    expect(
      order([
        [entry(1, 7n), entry(4, 10n)],
        [entry(2, 8n), entry(3, 9n)],
      ])
    ).toEqual([
      [1, [0]],
      [2, [1]],
      [3, [1]],
      [4, [0]],
    ]);
    // 3 and 4 meet in slot 9, and only 3 has its place.
    expect(
      order([
        [entry(1, 7n), entry(4, 9n)],
        [entry(2, 8n), entry(3, 9n, { index: 1 })],
      ])
    ).toBeNull();
  });

  test("lists that can't be one history", () => {
    // Out of order by slot.
    expect(mergeLists([[entry(1, 5n), entry(2, 4n)]])).toBeNull();
    // An entry twice in one list.
    expect(mergeLists([[entry(1, 5n), entry(1, 5n)]])).toBeNull();
    // One transaction with two slots, or two outcomes.
    expect(mergeLists([[entry(1, 5n)], [entry(1, 6n)]])).toBeNull();
    expect(
      mergeLists([[entry(1, 5n)], [entry(1, 5n, { failed: true })]])
    ).toBeNull();
    // Two lists that disagree on the order.
    expect(
      mergeLists([
        [entry(1, 5n), entry(2, 5n)],
        [entry(2, 5n), entry(1, 5n)],
      ])
    ).toBeNull();
  });

  test("no lists, or empty ones: no history", () => {
    expect(mergeLists([])).toEqual([]);
    expect(mergeLists([[], []])).toEqual([]);
  });
});

// The form kept is the store's: a test that the load writes what the store reads back.
test("what a load keeps is what the store reads back", async () => {
  const chain = new TestChain();
  buy(chain, 10n, 10n);
  const { storage, map } = memory();
  const store = createCostStore(storage, "costs");
  await load(nodeOver(chain), store, [held(chain)]);
  expect(JSON.parse(map.get("costs")!).version).toBe(COST_STORE_VERSION);
  expect(createCostStore(storage, "costs").get(MINT)).toEqual(store.get(MINT));
  // Typed as the store's own.
  const kept: Signature | null | undefined = store
    .get(MINT)
    ?.accounts.get(ACCOUNT);
  expect(kept).toBe(signatureOf(0));
});

// ---------------------------------------------------------------- what a browser loads

describe("what the browser loads", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** Every file and package `entry` loads, through the app's own code, types included. */
  function loadedBy(entry: string) {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (files.has(file)) continue;
      files.add(file);
      if (!file.endsWith(".ts")) continue;
      const source = readFileSync(path.join(ROOT, file), "utf8");
      for (const [, specifier] of source.matchAll(
        /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g
      )) {
        if (!specifier.startsWith(".") && !specifier.startsWith("@/")) {
          packages.add(specifier);
          continue;
        }
        const base = specifier.startsWith("@/")
          ? path.join(ROOT, specifier.slice(2))
          : path.resolve(path.dirname(path.join(ROOT, file)), specifier);
        const found = [base, `${base}.ts`, path.join(base, "index.ts")].find(
          (candidate) => existsSync(candidate) && statSync(candidate).isFile()
        );
        if (!found) throw new Error(`${file} imports ${specifier}: no file`);
        queue.push(path.relative(ROOT, found).split(path.sep).join("/"));
      }
    }
    return { files, packages };
  }

  test("the load, its reader and its store reach no server-only code: a page can import them", () => {
    for (const entry of [
      "app/lib/portfolio/load-costs.ts",
      "app/lib/portfolio/history.ts",
      "app/lib/portfolio/cost-store.ts",
      "app/lib/portfolio/cost.ts",
    ]) {
      const { files, packages } = loadedBy(entry);
      expect(packages.has("server-only")).toBe(false);
      expect([...files].filter((file) => file.includes("/server/"))).toEqual(
        []
      );
      // What it reads a transaction with is the server's own code, moved.
      if (entry.endsWith("cost.ts"))
        expect([...files]).toEqual(
          expect.arrayContaining([
            "app/lib/chain/swaps.ts",
            "app/lib/chain/payouts.ts",
            "app/lib/chain/program-data.ts",
            "app/lib/chain/transactions.ts",
          ])
        );
    }
    // And the server's modules read with the same code.
    for (const [server, chain] of [
      ["app/lib/server/pool-trades.ts", "app/lib/chain/swaps.ts"],
      ["app/lib/server/sale-payouts.ts", "app/lib/chain/payouts.ts"],
      ["app/lib/server/program-logs.ts", "app/lib/chain/program-data.ts"],
      ["app/lib/server/chain-history.ts", "app/lib/chain/transactions.ts"],
    ])
      expect(loadedBy(server).files.has(chain)).toBe(true);
    // It reads every file it follows from the disk: on a slow disk (a
    // Windows drive under WSL) that takes more than bun's 5 seconds.
  }, 30_000);
});
