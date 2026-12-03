import { describe, expect, test } from "bun:test";
import {
  pullTakenOut,
  rowsWithPulls,
  tradeKey,
  withNewest,
  withOlder,
  type TradesList,
  type TradesRow,
} from "./trades-list";
import type { MarketPull, MarketTrade } from "./types";

/** Trade number `n`: the higher, the newer. */
const trade = (n: number, ordinal = 0): MarketTrade => ({
  signature: `sig${n}`,
  ordinal,
  at: 1_762_800_000 + n,
  side: n % 2 ? "buy" : "sell",
  amount: { sol: "0.010000000", lamports: "10000000" },
  tokens: "4883429968",
  trader: { wallet: "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" },
});
/** The trades from `newest` down to `oldest`, as a page lists them. */
const page = (newest: number, oldest: number, older: string | null = null) => ({
  trades: Array.from({ length: newest - oldest + 1 }, (_, index) =>
    trade(newest - index)
  ),
  older,
});
const numbers = (list: TradesList) =>
  list.trades.map((one) => Number(one.signature.slice(3)));

describe("a token's trades, put together from the route's pages", () => {
  test("the first page is the list", () => {
    const list = withNewest(null, page(30, 6, "c6"));
    expect(numbers(list)).toEqual(page(30, 6).trades.map((_, i) => 30 - i));
    expect(list.older).toBe("c6");
    // An empty first page is an empty list.
    expect(withNewest(null, { trades: [], older: null })).toEqual({
      trades: [],
      older: null,
    });
  });

  test("what is new comes in on top, and the rest stays as it was read", () => {
    const first = withNewest(null, page(30, 6, "c6"));
    const loaded = withOlder(first, "c6", page(5, 1, null));
    // Three new trades: the newest page now runs from 33 down to 9.
    const next = withNewest(loaded, page(33, 9, "c9"));
    expect(numbers(next)).toEqual(
      Array.from({ length: 33 }, (_, index) => 33 - index)
    );
    // The list's end is where the older pages left it, not the new page's.
    expect(next.older).toBeNull();
    // Nothing twice.
    expect(new Set(next.trades.map(tradeKey)).size).toBe(next.trades.length);
  });

  test("the same page again changes nothing, and keeps the list itself", () => {
    const list = withOlder(
      withNewest(null, page(30, 6, "c6")),
      "c6",
      page(5, 3, "c3")
    );
    expect(withNewest(list, page(30, 6, "c6"))).toBe(list);
  });

  test("more new trades than a page holds: the list starts again from the newest", () => {
    const list = withOlder(
      withNewest(null, page(30, 6, "c6")),
      "c6",
      page(5, 1, null)
    );
    const next = withNewest(list, page(80, 56, "c56"));
    expect(numbers(next)).toEqual(
      Array.from({ length: 25 }, (_, index) => 80 - index)
    );
    expect(next.older).toBe("c56");
  });

  test("a page without trades doesn't empty a list that has some", () => {
    const list = withNewest(null, page(30, 6, "c6"));
    expect(withNewest(list, { trades: [], older: null })).toBe(list);
    // A list without any takes the page.
    const empty = withNewest(null, { trades: [], older: null });
    expect(numbers(withNewest(empty, page(3, 1)))).toEqual([3, 2, 1]);
  });

  test("an older page goes below, without what is already listed", () => {
    const list = withNewest(null, page(30, 6, "c6"));
    const more = withOlder(list, "c6", page(7, 2, "c2"));
    expect(numbers(more)).toEqual(
      Array.from({ length: 29 }, (_, index) => 30 - index)
    );
    expect(more.older).toBe("c2");
    expect(numbers(withOlder(more, "c2", { trades: [], older: null }))).toEqual(
      numbers(more)
    );
  });

  test("an older page that arrives after the list started again isn't put under it", () => {
    const list = withNewest(null, page(30, 6, "c6"));
    // More new trades than a page holds came in while the older page was
    // on its way: the list starts again from the newest.
    const restarted = withNewest(list, page(200, 176, "c176"));
    // The page asked for with the old list's end arrives now. Under the
    // new list it would leave a gap of 170 trades that nothing shows.
    const late = withOlder(restarted, "c6", page(5, 1, null));
    expect(late).toBe(restarted);
    expect(numbers(late)).toEqual(
      Array.from({ length: 25 }, (_, index) => 200 - index)
    );
    expect(late.older).toBe("c176");
    // Asked for again with the new list's end, the next page joins it.
    expect(numbers(withOlder(late, "c176", page(175, 151, "c151")))).toEqual(
      Array.from({ length: 50 }, (_, index) => 200 - index)
    );
  });

  test("two trades of one transaction are two trades", () => {
    const both = { trades: [trade(5, 1), trade(5, 0), trade(4)], older: null };
    const list = withNewest(null, both);
    expect(list.trades).toHaveLength(3);
    const next = withNewest(list, {
      trades: [trade(6), trade(5, 1), trade(5, 0)],
      older: null,
    });
    expect(next.trades.map(tradeKey)).toEqual([
      "sig6:0",
      "sig5:1",
      "sig5:0",
      "sig4:0",
    ]);
  });
});

/** A pull at the time of trade `n` plus `seconds`. */
const pull = (n: number, seconds = 0, paid = "101720363"): MarketPull => ({
  number: 1,
  at: 1_762_800_000 + n + seconds,
  signature: `pull${n}:${seconds}`,
  paid: { sol: "0.101720363", lamports: paid },
  kept: { sol: "0.000000000", lamports: "0" },
  restartPending: false,
});
/** The rows as their names: a trade by its number, a pull as "pull". */
const named = (rows: TradesRow[] | null) =>
  rows?.map((row) =>
    row.kind === "trade"
      ? Number(row.trade.signature.slice(3))
      : row.pull.signature
  ) ?? null;

describe("the token's pulls among its trades (the user, 2026-12-03: a pull row in trades)", () => {
  test("a pull goes above the first trade it is newer than, or as new as", () => {
    const { trades } = page(5, 1);
    expect(
      named(rowsWithPulls(trades, [pull(9), pull(3, 0), pull(1, 0.5)], false))
    ).toEqual(["pull9:0", 5, 4, "pull3:0", 3, 2, "pull1:0.5", 1]);
  });

  test("a pull older than every trade listed waits while older trades can be loaded, and comes last at the list's end", () => {
    const { trades } = page(5, 3);
    expect(named(rowsWithPulls(trades, [pull(4), pull(1)], true))).toEqual([
      5,
      "pull4:0",
      4,
      3,
    ]);
    expect(named(rowsWithPulls(trades, [pull(4), pull(1)], false))).toEqual([
      5,
      "pull4:0",
      4,
      3,
      "pull1:0",
    ]);
    // No trades yet: the pulls only once nothing older is left to load.
    expect(named(rowsWithPulls([], [pull(1)], true))).toEqual([]);
    expect(named(rowsWithPulls([], [pull(1)], false))).toEqual(["pull1:0"]);
  });

  test("pulls in any order are put in time order; no pulls, the trades alone; no trades read yet, nothing", () => {
    const { trades } = page(3, 1);
    expect(
      named(rowsWithPulls(trades, [pull(0), pull(2, 0.5), pull(4)], false))
    ).toEqual(["pull4:0", 3, "pull2:0.5", 2, 1, "pull0:0"]);
    expect(named(rowsWithPulls(trades, null, false))).toEqual([3, 2, 1]);
    expect(named(rowsWithPulls(trades, [], true))).toEqual([3, 2, 1]);
    expect(rowsWithPulls(null, [pull(1)], false)).toBeNull();
  });

  test("a trade whose time isn't known stays where the route put it", () => {
    const unknown = { ...trade(4), at: null };
    const trades = [trade(5), unknown, trade(3)];
    expect(named(rowsWithPulls(trades, [pull(3, 0.5)], false))).toEqual([
      5,
      4,
      "pull3:0.5",
      3,
    ]);
  });

  test("each row is named once: a trade by its key, a pull by its transaction", () => {
    const rows = rowsWithPulls(page(2, 1).trades, [pull(3)], false) ?? [];
    expect(rows.map((row) => row.key)).toEqual([
      "pull:pull3:0",
      "sig2:0",
      "sig1:0",
    ]);
  });

  test("what a pull took out: what it paid into the wallet and what it left in the vault", () => {
    expect(pullTakenOut(pull(1))).toEqual({ lamports: "101720363" });
    expect(
      pullTakenOut({
        ...pull(1),
        kept: { sol: "0.000000500", lamports: "500" },
      })
    ).toEqual({ lamports: "101720863" });
    expect(pullTakenOut({ ...pull(1), kept: null })).toEqual({
      lamports: "101720363",
    });
    expect(pullTakenOut({ ...pull(1), paid: null, kept: null })).toBeNull();
  });
});
