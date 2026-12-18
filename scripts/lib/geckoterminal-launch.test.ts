import { describe, expect, test } from "bun:test";
import {
  after,
  DEFAULT_MINUTES,
  firstTradeAt,
  parseLaunchArguments,
  poolsSince,
  TRADES_LISTED,
} from "./geckoterminal-launch";

describe("the launch check's arguments", () => {
  test("an hour and any number of pools unless told otherwise", () => {
    expect(DEFAULT_MINUTES).toBe(60);
    expect(parseLaunchArguments([])).toEqual({ minutes: 60, pools: null });
    expect(parseLaunchArguments(["--pools", "3", "--minutes", "180"])).toEqual({
      minutes: 180,
      pools: 3,
    });
  });

  test("whatever else is refused, in words for whoever typed it", () => {
    for (const [argv, said] of [
      [["--pool", "3"], "only --minutes and --pools can be given"],
      [["3"], "only --minutes and --pools can be given"],
      [["--pools"], "--pools takes a whole number from 1"],
      [["--minutes", "0"], "--minutes takes a whole number from 1"],
      [["--minutes", "1.5"], "--minutes takes a whole number from 1"],
      [["--minutes", "-5"], "--minutes takes a whole number from 1"],
      [["--pools", "1", "--pools", "2"], "--pools is given twice"],
    ] as const)
      expect(() => parseLaunchArguments(argv)).toThrow(said);
  });
});

describe("GeckoTerminal's list of new pools", () => {
  const MINT = "F9b1WdM5vBivjay9rJDeea3hWpiuZrncqVyPRiVDpump";
  /** An entry of the list, as seen on 2026-12-14. */
  const entry = (
    attributes: Record<string, unknown>,
    token: unknown = { data: { id: `solana_${MINT}`, type: "token" } }
  ) => ({
    id: "solana_2AsEokTw3ci3RbETRMqkCSa3p7hdakdAc4q2tGhWXvrr",
    type: "pool",
    attributes: {
      address: "2AsEokTw3ci3RbETRMqkCSa3p7hdakdAc4q2tGhWXvrr",
      name: "DRKT / SOL",
      pool_created_at: "2026-12-14T20:35:41Z",
      base_token_price_usd: "0.00003763811988",
      ...attributes,
    },
    relationships: { base_token: token },
  });
  const CREATED = Date.UTC(2026, 11, 14, 20, 35, 41);

  test("those created since, with their name, token, when, and whether they have a price", () => {
    const body = {
      data: [
        entry({}),
        entry({ address: "new", name: null, base_token_price_usd: null }),
        entry({ address: "old", pool_created_at: "2026-12-14T20:35:40Z" }),
      ],
    };
    expect(poolsSince(body, CREATED)).toEqual([
      {
        address: "2AsEokTw3ci3RbETRMqkCSa3p7hdakdAc4q2tGhWXvrr",
        name: "DRKT / SOL",
        mint: MINT,
        createdAt: CREATED,
        priced: true,
      },
      {
        address: "new",
        name: "(no name)",
        mint: MINT,
        createdAt: CREATED,
        priced: false,
      },
    ]);
  });

  test("an entry without an address, a token or a time is left out; what isn't a list is none", () => {
    expect(
      poolsSince(
        {
          data: [
            entry({ address: 7 }),
            entry({ pool_created_at: null }),
            entry({ pool_created_at: "soon" }),
            entry({}, null),
            entry({}, { data: null }),
            entry({}, { data: { id: `base_${MINT}` } }),
            entry({}, { data: { id: "solana_" } }),
            { ...entry({}), relationships: undefined },
            { id: "x" },
            null,
          ],
        },
        0
      )
    ).toEqual([]);
    for (const body of [null, [], {}, { data: null }, { data: {} }, "x"])
      expect(poolsSince(body, 0)).toBeNull();
  });
});

describe("a pool's first trade", () => {
  const trade = (at: unknown) => ({
    id: "x",
    type: "trade",
    attributes: { block_timestamp: at, kind: "buy" },
  });

  test("the oldest of its trades, in whatever order they come", () => {
    expect(
      firstTradeAt({
        data: [
          trade("2026-12-14T21:16:00Z"),
          trade("2026-12-14T21:13:47Z"),
          trade("2026-12-14T21:13:48Z"),
          trade(null),
          {},
          null,
        ],
      })
    ).toBe(Date.UTC(2026, 11, 14, 21, 13, 47));
  });

  test("none where there is no trade, no list, or a full one: that holds the newest alone", () => {
    for (const body of [null, {}, { data: {} }, { data: [] }, { data: [{}] }])
      expect(firstTradeAt(body)).toBeNull();
    expect(TRADES_LISTED).toBe(300);
    const trades = Array.from({ length: 300 }, () =>
      trade("2026-12-14T21:13:47Z")
    );
    expect(firstTradeAt({ data: trades })).toBeNull();
    expect(firstTradeAt({ data: trades.slice(1) })).not.toBeNull();
  });
});

test("how long after: whole seconds, never below 0, and a dash for what never came", () => {
  expect(after(42_500, 0)).toBe("43 s");
  // The block's time runs a second or so ahead of this machine's clock.
  expect(after(0, 1_400)).toBe("0 s");
  expect(after(null, 0)).toBe("—");
});
