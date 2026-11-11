import { describe, expect, test } from "bun:test";
import type { KnownPerson } from "../identity/types";
import { handleOf, joinPeople, tokenLabel } from "./join";

const person = (
  tokenNumber: number,
  relation: KnownPerson["relation"],
  benchHandle: string | null = null
): KnownPerson => ({
  tokenNumber,
  relation,
  xHandle: `x${tokenNumber}`,
  benchHandle,
  name: null,
  avatarUrl: null,
});

describe("who a page may name", () => {
  test("the public profiles and the viewer's own people, by token number", () => {
    const people = joinPeople(
      [person(5, "published"), person(9, "pulled")],
      [person(7, "self"), person(12, "connection")]
    );
    expect([...people.keys()].sort((a, b) => a - b)).toEqual([5, 7, 9, 12]);
    expect(people.get(13)).toBeUndefined();
  });

  test("someone in both lists is known the viewer's way", () => {
    const people = joinPeople([person(9, "pulled")], [person(9, "connection")]);
    expect(people.get(9)?.relation).toBe("connection");
  });

  test("a token is TT n for everyone, and TT n (@handle) for whoever may see its owner", () => {
    expect(tokenLabel(5)).toBe("TT 5");
    expect(tokenLabel(5, person(5, "connection", "lena"))).toBe("TT 5 (@lena)");
  });

  test("the handle is the Bench handle, or the X handle until there is one", () => {
    expect(handleOf(person(5, "self", "lena"))).toBe("lena");
    expect(handleOf(person(5, "self"))).toBe("x5");
  });
});
