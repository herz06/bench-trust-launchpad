import { describe, expect, test } from "bun:test";
import type { KnownPerson } from "../identity/types";
import { joinPeople } from "../people/join";
import { ownerOf, totalLabel, tradeRows, volumeTotalLabel } from "./trade-rows";
import type { MarketAmount, MarketToken } from "./types";

const amount = (sol: number, usd: number | null = sol * 100): MarketAmount => ({
  usd: usd === null ? null : String(usd),
  sol: sol.toFixed(9),
  lamports: String(BigInt(Math.round(sol * 1e9))),
});

const token = (
  number: number,
  capSol: number,
  more: Partial<MarketToken> = {}
): MarketToken => ({
  number,
  mint: `mint${number}`,
  pool: `pool${number}`,
  price: { usd: "0.0002", sol: "0.000002" },
  marketCap: amount(capSol),
  trustedWith: amount(1),
  pulls: 0,
  lastPullAt: null,
  restartPending: false,
  atMinimum: false,
  trend: null,
  launchedAt: 1_000 + number,
  ownerConfirmed: true,
  presaleTokens: "796036174716",
  connections: 3,
  ...more,
});

const person = (
  tokenNumber: number,
  relation: KnownPerson["relation"],
  handle: string
): KnownPerson => ({
  tokenNumber,
  relation,
  xHandle: `${handle}_x`,
  benchHandle: handle,
  name: `${handle} Name`,
  avatarUrl: null,
});

const tokens = [
  token(9, 50, { pulls: 1, lastPullAt: 900 }),
  token(10, 80),
  token(12, 80, { launchedAt: 5_000 }),
  token(15, 60, { pulls: 2 }),
];
const everyone = [
  person(9, "pulled", "herz0g"),
  person(15, "published", "dn6"),
];
const mine = [person(12, "connection", "lena"), person(7, "self", "me")];
const base = {
  tokens,
  people: joinPeople(everyone, mine),
  publicNumbers: new Set(everyone.map((one) => one.tokenNumber)),
  mutual: { "10": [12, 99] },
  filter: "mcap" as const,
  search: "",
};
const numbers = (rows: { token: MarketToken }[]) =>
  rows.map((row) => row.token.number);

/** A token's GeckoTerminal figures, as the routes give them. */
const trend = (
  volume24hUsd: number | null,
  change24hPct: number | null = 1
) => ({
  trend: { volume24hUsd, change24hPct, spark7d: null },
});

describe("the Trade page's list", () => {
  test("trending: the most traded in 24 hours first; tokens without a figure after, by market cap", () => {
    const traded = [
      token(9, 50, trend(1_200)),
      token(10, 80),
      token(12, 70, trend(9_000)),
      token(15, 60, trend(null)),
      token(16, 90, trend(1_200)),
      token(17, 20, trend(Number.NaN)),
    ];
    expect(
      numbers(tradeRows({ ...base, tokens: traded, filter: "trending" }))
    ).toEqual([12, 16, 9, 10, 15, 17]);
  });

  test("trending without any 24h figure (devnet) is the market cap order", () => {
    expect(numbers(tradeRows({ ...base, filter: "trending" }))).toEqual(
      numbers(tradeRows({ ...base, filter: "mcap" }))
    );
  });

  test("the 24h volume tile adds up the figures there are, and says nothing without one", () => {
    expect(
      volumeTotalLabel([
        token(9, 50, trend(1_250)),
        token(10, 80),
        token(12, 70, trend(250.5)),
        token(15, 60, trend(-5)),
      ])
    ).toBe("$1,501");
    expect(volumeTotalLabel([token(9, 50), token(10, 80, trend(null))])).toBe(
      "—"
    );
    expect(volumeTotalLabel([])).toBe("—");
  });

  test("by market cap: the largest first, the lower number first where equal", () => {
    expect(numbers(tradeRows(base))).toEqual([10, 12, 15, 9]);
  });

  test("new: the newest launch first", () => {
    expect(numbers(tradeRows({ ...base, filter: "new" }))).toEqual([
      12, 15, 10, 9,
    ]);
  });

  test("public profiles: the tokens whose owner everyone may see", () => {
    expect(numbers(tradeRows({ ...base, filter: "public" }))).toEqual([15, 9]);
  });

  test("anonymous: the tokens whose owner this viewer may not see", () => {
    expect(numbers(tradeRows({ ...base, filter: "anon" }))).toEqual([10]);
    // Signed out, a connection's token is anonymous too.
    expect(
      numbers(
        tradeRows({ ...base, people: joinPeople(everyone, []), filter: "anon" })
      )
    ).toEqual([10, 12]);
  });

  test("a row names its owner only where the viewer may see them", () => {
    const rows = tradeRows(base);
    const row = (number: number) =>
      rows.find((one) => one.token.number === number)!;
    expect(row(12).label).toBe("TT 12 (@lena)");
    expect(row(12).owner?.relation).toBe("connection");
    expect(row(10).label).toBe("TT 10");
    expect(row(10).owner).toBeNull();
  });

  test("the red circle is for a token whose owner has pulled at least once", () => {
    const pulled = tradeRows(base)
      .filter((row) => row.pulled)
      .map((row) => row.token.number);
    expect(pulled.sort((a, b) => a - b)).toEqual([9, 15]);
  });

  test("the viewer's connections among an owner's: only people the viewer has", () => {
    const row = tradeRows(base).find((one) => one.token.number === 10)!;
    // 99 is in the answer but not among the viewer's people: it is left out.
    expect(row.mutual.map((one) => one.tokenNumber)).toEqual([12]);
    expect(
      tradeRows(base).find((one) => one.token.number === 9)!.mutual
    ).toEqual([]);
  });

  test("the viewer is among a connection's connections: first, by their own picture, and only there", () => {
    const rows = tradeRows({ ...base, mutual: { "10": [12], "12": [99, 7] } });
    const row = (number: number) =>
      rows.find((one) => one.token.number === number)!;
    // TT 12's owner is the viewer's connection, so the viewer is one of
    // theirs: drawn first, and once, whatever the answer holds.
    expect(
      row(12).mutual.map((one) => [one.tokenNumber, one.relation])
    ).toEqual([[7, "self"]]);
    // Not where the owner isn't the viewer's connection.
    expect(row(10).mutual.map((one) => one.tokenNumber)).toEqual([12]);
    expect(row(9).mutual).toEqual([]);
    // Without the viewer's own entry (not yet confirmed on the chain), nobody.
    const withoutSelf = tradeRows({
      ...base,
      people: joinPeople(everyone, [person(12, "connection", "lena")]),
    });
    expect(withoutSelf.find((one) => one.token.number === 12)!.mutual).toEqual(
      []
    );
  });

  test("the public profiles among an owner's connections: after the viewer's own, each once, only people in the answers (2026-12-02)", () => {
    const rows = tradeRows({
      ...base,
      mutual: { "10": [12] },
      // herz0g (TT 9) pulled and dn6 (TT 15) published. 12 is the viewer's
      // connection, already drawn for TT 10; 77 is in no answer.
      publicConnected: { "10": [9, 12, 15, 77], "12": [9] },
    });
    const row = (number: number) =>
      rows.find((one) => one.token.number === number)!;
    expect(row(10).mutual.map((one) => one.tokenNumber)).toEqual([12]);
    expect(
      row(10).publicConnections.map((one) => [one.tokenNumber, one.relation])
    ).toEqual([
      [9, "pulled"],
      [15, "published"],
    ]);
    expect(row(12).publicConnections.map((one) => one.tokenNumber)).toEqual([
      9,
    ]);
    expect(row(9).publicConnections).toEqual([]);
    // Nobody for a token whose owner isn't confirmed, and nobody without
    // the answer's list.
    const unconfirmed = tradeRows({
      ...base,
      tokens: [token(10, 80, { ownerConfirmed: false })],
      publicConnected: { "10": [9] },
    });
    expect(unconfirmed[0].publicConnections).toEqual([]);
    expect(
      tradeRows(base).every((one) => one.publicConnections.length === 0)
    ).toBe(true);
  });

  test("a search by number finds that token, however it is written", () => {
    for (const search of ["12", "TT 12", "tt12", " Tt 12 "])
      expect(numbers(tradeRows({ ...base, search }))).toEqual([12]);
    expect(numbers(tradeRows({ ...base, search: "1" }))).toEqual([]);
  });

  test("a search by handle or name finds only owners the viewer may see", () => {
    expect(numbers(tradeRows({ ...base, search: "@len" }))).toEqual([12]);
    expect(numbers(tradeRows({ ...base, search: "DN6_X" }))).toEqual([15]);
    expect(numbers(tradeRows({ ...base, search: "herz0g name" }))).toEqual([9]);
    // Signed out, the same search finds nothing: TT 12's owner isn't shown.
    expect(
      numbers(
        tradeRows({ ...base, people: joinPeople(everyone, []), search: "len" })
      )
    ).toEqual([]);
  });

  test("nobody is put to a token whose owner isn't confirmed, whatever the lists hold for its number", () => {
    // The lists go by number. Here they hold someone for 9 (public), for 12
    // (the viewer's connection) and for 15 (public), from before these
    // tokens turned out to be someone else's on the chain.
    const unconfirmed = tokens.map((one) => ({
      ...one,
      ownerConfirmed: false,
      connections: null,
    }));
    const rows = tradeRows({
      ...base,
      tokens: unconfirmed,
      mutual: { "9": [12], "10": [12] },
    });
    expect(rows.map((row) => [row.label, row.owner, row.mutual])).toEqual([
      ["TT 10", null, []],
      ["TT 12", null, []],
      ["TT 15", null, []],
      ["TT 9", null, []],
    ]);
    // They are anonymous tokens for every filter and every search.
    expect(
      numbers(tradeRows({ ...base, tokens: unconfirmed, filter: "public" }))
    ).toEqual([]);
    expect(
      numbers(tradeRows({ ...base, tokens: unconfirmed, filter: "anon" }))
    ).toEqual([10, 12, 15, 9]);
    for (const search of ["herz0g", "lena", "dn6", "@dn6", "Name"])
      expect(tradeRows({ ...base, tokens: unconfirmed, search })).toEqual([]);
    // By number they are still found, and the red circle is the chain's.
    const [nine] = tradeRows({ ...base, tokens: unconfirmed, search: "TT 9" });
    expect([nine.label, nine.pulled]).toEqual(["TT 9", true]);

    // One token of the list, and only that one.
    const mixed = tokens.map((one) =>
      one.number === 12 ? { ...one, ownerConfirmed: false } : one
    );
    expect(
      tradeRows({ ...base, tokens: mixed }).map((row) => row.label)
    ).toEqual(["TT 10", "TT 12", "TT 15 (@dn6)", "TT 9 (@herz0g)"]);
    expect(ownerOf(mixed[2], base.people)).toBeNull();
    expect(ownerOf(tokens[2], base.people)?.benchHandle).toBe("lena");
  });

  test("a tile adds up in dollars only where every amount has a dollar figure", () => {
    expect(totalLabel([amount(50), amount(80)])).toBe("$13.0K");
    expect(totalLabel([amount(50), amount(80, null)])).toBe("130 SOL");
    expect(totalLabel([])).toBe("$0");
  });
});
