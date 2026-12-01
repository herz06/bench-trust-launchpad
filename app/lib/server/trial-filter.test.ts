import "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { createTrialFilter } from "./trial-filter";

const mint = (name: string) => `${name}Mint` as Address;
const wallet = (name: string) => `${name}Wallet` as Address;

/** A list as the chain gives it: two members' tokens around two trial tokens. */
const SALES = [
  { number: 7, mint: mint("seven"), owner: wallet("seven") },
  { number: 99_000_001, mint: mint("trialOne"), owner: wallet("trialOne") },
  { number: 99_000_000, mint: mint("lastMember"), owner: wallet("last") },
  { number: 99_999_999, mint: mint("trialLast"), owner: wallet("trialLast") },
];
const DEPOSITS = [
  { mint: mint("seven"), depositor: wallet("a"), amount: 1n },
  { mint: mint("trialOne"), depositor: wallet("a"), amount: 2n },
  { mint: mint("trialLast"), depositor: wallet("b"), amount: 3n },
  { mint: mint("lastMember"), depositor: wallet("b"), amount: 4n },
];
const NUMBERS = new Map<Address, number>([
  [wallet("seven"), 7],
  [wallet("trialOne"), 99_000_001],
  [wallet("last"), 99_000_000],
  [wallet("trialLast"), 99_999_999],
]);
const PEOPLE = [
  { tokenNumber: 7, xHandle: "seven" },
  { tokenNumber: 99_000_001, xHandle: "trialone" },
  { tokenNumber: 99_000_000, xHandle: "last" },
];

describe("the trial tokens' filter", () => {
  test("hidden: the list of sales loses the trial tokens and nothing else, in the list's order", () => {
    const filter = createTrialFilter(true);
    expect(filter.hidden).toBe(true);
    expect(filter.sales(SALES)).toEqual([SALES[0], SALES[2]]);
    // The list it was given isn't changed.
    expect(SALES).toHaveLength(4);
  });

  test("hidden: deposits into a trial token's sale are left out once a list has named its mint", () => {
    const filter = createTrialFilter(true);
    filter.sales(SALES);
    expect(filter.deposits(DEPOSITS)).toEqual([DEPOSITS[0], DEPOSITS[3]]);
  });

  test("hidden: a trial token's mint stays known when a later list lacks the token", () => {
    const filter = createTrialFilter(true);
    filter.sales(SALES);
    // A read cut short, or the node's list a token short: the mint is a trial token's for good.
    filter.sales([SALES[0]]);
    filter.sales([]);
    expect(filter.deposits(DEPOSITS)).toEqual([DEPOSITS[0], DEPOSITS[3]]);
    // And a token a later list names first is left out from then on.
    const later = createTrialFilter(true);
    later.sales([SALES[0], SALES[1]]);
    expect(later.deposits(DEPOSITS)).toEqual([
      DEPOSITS[0],
      DEPOSITS[2],
      DEPOSITS[3],
    ]);
    later.sales([SALES[3]]);
    expect(later.deposits(DEPOSITS)).toEqual([DEPOSITS[0], DEPOSITS[3]]);
  });

  test("hidden: before any list it knows no trial mint, which is why the server reads a list first", () => {
    expect(createTrialFilter(true).deposits(DEPOSITS)).toEqual(DEPOSITS);
  });

  test("hidden: a wallet that owns a trial token has no number; the others keep theirs", () => {
    const kept = createTrialFilter(true).numbers(NUMBERS);
    expect([...kept]).toEqual([
      [wallet("seven"), 7],
      [wallet("last"), 99_000_000],
    ]);
    expect(NUMBERS.size).toBe(4);
  });

  test("hidden: people lose the owners of trial tokens", () => {
    expect(createTrialFilter(true).people(PEOPLE)).toEqual([
      PEOPLE[0],
      PEOPLE[2],
    ]);
  });

  test("shown: everything passes as it came, trial tokens too", () => {
    const filter = createTrialFilter(false);
    expect(filter.hidden).toBe(false);
    expect(filter.sales(SALES)).toEqual(SALES);
    expect(filter.deposits(DEPOSITS)).toEqual(DEPOSITS);
    expect([...filter.numbers(NUMBERS)]).toEqual([...NUMBERS]);
    expect(filter.people(PEOPLE)).toEqual(PEOPLE);
  });

  test("two filters share nothing: what one learned of the mints the other doesn't know", () => {
    const one = createTrialFilter(true);
    one.sales(SALES);
    expect(createTrialFilter(true).deposits(DEPOSITS)).toEqual(DEPOSITS);
    expect(one.deposits(DEPOSITS)).toHaveLength(2);
  });
});
