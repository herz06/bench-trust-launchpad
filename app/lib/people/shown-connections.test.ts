import { describe, expect, test } from "bun:test";
import type { KnownPerson } from "../identity/types";
import { CONNECTIONS_SHOWN, shownConnections } from "./shown-connections";

const person = (tokenNumber: number): KnownPerson => ({
  tokenNumber,
  xHandle: `member${tokenNumber}`,
  benchHandle: null,
  name: null,
  avatarUrl: null,
  relation: "connection",
});
const people = new Map([1, 2, 3, 4, 5, 6, 7].map((n) => [n, person(n)]));

describe("an owner's connections as a page draws them", () => {
  test("the viewer's own by name, the others as dots, and how many more", () => {
    expect(CONNECTIONS_SHOWN).toBe(5);
    expect(shownConnections({ count: 12, mutual: [2, 1], people })).toEqual({
      mutual: [person(2), person(1)],
      named: [person(2), person(1)],
      dots: 3,
      more: 7,
    });
    // Fewer connections than fit: no dot too many.
    expect(shownConnections({ count: 2, mutual: [], people })).toEqual({
      mutual: [],
      named: [],
      dots: 2,
      more: 0,
    });
    expect(shownConnections({ count: 1, mutual: [3], people })).toEqual({
      mutual: [person(3)],
      named: [person(3)],
      dots: 0,
      more: 0,
    });
    expect(shownConnections({ count: 0, mutual: [], people })).toEqual({
      mutual: [],
      named: [],
      dots: 0,
      more: 0,
    });
  });

  test("more of the viewer's own than fit: the first few by name, all of them kept for the list", () => {
    const shown = shownConnections({
      count: 9,
      mutual: [1, 2, 3, 4, 5, 6, 7],
      people,
    });
    expect(shown?.named.map((one) => one.tokenNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(shown?.mutual).toHaveLength(7);
    expect(shown?.dots).toBe(0);
    expect(shown?.more).toBe(4);
  });

  test("a number the viewer has no person for is nobody: a dot at most", () => {
    expect(shownConnections({ count: 3, mutual: [99, 1], people })).toEqual({
      mutual: [person(1)],
      named: [person(1)],
      dots: 2,
      more: 0,
    });
  });

  test("a count that lags behind the viewer's own connections never goes below zero", () => {
    // The public count is read every ten minutes; the viewer's own people at once.
    expect(shownConnections({ count: 1, mutual: [1, 2], people })).toEqual({
      mutual: [person(1), person(2)],
      named: [person(1), person(2)],
      dots: 0,
      more: 0,
    });
  });

  test("without a count there is nothing to draw", () => {
    expect(shownConnections({ count: null, mutual: [1], people })).toBeNull();
  });
});
