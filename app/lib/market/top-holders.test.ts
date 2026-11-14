import { describe, expect, test } from "bun:test";
import type { KnownPerson } from "../identity/types";
import { joinPeople } from "../people/join";
import { shownOfTotal, topHolderRows } from "./top-holders";
import type { MarketHolder } from "./types";

const person = (
  tokenNumber: number,
  relation: KnownPerson["relation"],
  benchHandle: string | null = null
): KnownPerson => ({
  tokenNumber,
  relation,
  xHandle: `x${tokenNumber}`,
  benchHandle,
  name: `Person ${tokenNumber}`,
  avatarUrl: null,
});

const WALLET = "hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t";
const OTHER = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a";

/** TT 9 is a connection's token, TT 4 a public profile's; TT 12's owner the viewer may not see. */
const PEOPLE = joinPeople(
  [person(4, "published")],
  [person(9, "connection", "lena")]
);

const HOLDERS: MarketHolder[] = [
  // 796,036.174716 tokens: 3.79% of the supply.
  { party: { tt: 9 }, amount: "796036174716" },
  { party: { wallet: WALLET }, amount: "2100000000" },
  { party: { tt: 12 }, amount: "1500000" },
  { party: { tt: 4 }, amount: "1" },
  { party: { wallet: OTHER }, amount: "0" },
];

describe("a live token's largest holders as its page lists them", () => {
  test("in the route's order, 1 for the largest: a token number as the page names it, or the bare wallet; the share of the supply and the tokens", () => {
    expect(topHolderRows(HOLDERS, PEOPLE)).toEqual([
      {
        key: "tt9",
        rank: 1,
        holder: { label: "TT 9 (@lena)" },
        share: "3.79%",
        tokens: "796,036",
      },
      {
        key: WALLET,
        rank: 2,
        holder: { wallet: WALLET },
        share: "0.01%",
        tokens: "2,100",
      },
      {
        key: "tt12",
        rank: 3,
        holder: { label: "TT 12" },
        share: "<0.01%",
        tokens: "1.5",
      },
      {
        key: "tt4",
        rank: 4,
        holder: { label: "TT 4 (@x4)" },
        share: "<0.01%",
        tokens: "<0.01",
      },
      {
        key: OTHER,
        rank: 5,
        holder: { wallet: OTHER },
        share: "0%",
        tokens: "0",
      },
    ]);
  });

  test("a person is put to a number only from the viewer's lists: the same answer names nobody for a visitor", () => {
    const rows = topHolderRows(HOLDERS, new Map());
    expect(rows.map((row) => row.holder)).toEqual([
      { label: "TT 9" },
      { wallet: WALLET },
      { label: "TT 12" },
      { label: "TT 4" },
      { wallet: OTHER },
    ]);
    // And a wallet is never given a person, whoever the lists hold.
    const everyone = joinPeople(
      [],
      Array.from({ length: 20 }, (_, n) => person(n, "connection", `p${n}`))
    );
    for (const row of topHolderRows(HOLDERS, everyone))
      if ("wallet" in row.holder)
        expect(Object.keys(row.holder)).toEqual(["wallet"]);
    // Nothing of a person but the handle in the label: no name, no picture.
    expect(JSON.stringify(topHolderRows(HOLDERS, PEOPLE))).not.toContain(
      "Person"
    );
  });

  test("each row has a key of its own, and the list given isn't changed", () => {
    const given = structuredClone(HOLDERS);
    const keys = topHolderRows(given, PEOPLE).map((row) => row.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(given).toEqual(HOLDERS);
    expect(topHolderRows([], PEOPLE)).toEqual([]);
  });

  test("what is no amount gets no figure", () => {
    for (const amount of ["", "-1", "1.5", "1e9", "abc"])
      expect(
        topHolderRows([{ party: { tt: 9 }, amount }], PEOPLE).map((row) => [
          row.share,
          row.tokens,
        ])
      ).toEqual([["—", "—"]]);
  });
});

describe("how many of the holders the list shows", () => {
  const listOf = (shown: number, total: number) => ({
    holders: Array.from({ length: shown }, (_, n): MarketHolder => ({
      party: { tt: n },
      amount: "1",
    })),
    total,
  });

  test("where the list leaves some out, it says how many it shows of how many", () => {
    expect(shownOfTotal(listOf(20, 21))).toBe(
      "The largest 20 of 21 holders are shown."
    );
    expect(shownOfTotal(listOf(20, 12_345))).toBe(
      "The largest 20 of 12,345 holders are shown."
    );
    expect(shownOfTotal(listOf(3, 4))).toBe(
      "The largest 3 of 4 holders are shown."
    );
  });

  test("where it holds them all, nothing; and nothing for an empty list", () => {
    expect(shownOfTotal(listOf(20, 20))).toBeNull();
    expect(shownOfTotal(listOf(1, 1))).toBeNull();
    expect(shownOfTotal(listOf(0, 0))).toBeNull();
    // An answer whose count trails its own list says nothing either.
    expect(shownOfTotal(listOf(5, 3))).toBeNull();
    expect(shownOfTotal(listOf(0, 7))).toBeNull();
  });
});
