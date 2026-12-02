import { describe, expect, test } from "bun:test";
import type { KnownPerson } from "../identity/types";
import type { MarketAmount, MarketToken } from "../market/types";
import { joinPeople } from "./join";
import { connectionCircles } from "./token-connections";

const amount = (sol: number): MarketAmount => ({
  usd: String(sol * 100),
  sol: sol.toFixed(9),
  lamports: String(BigInt(Math.round(sol * 1e9))),
});

const token = (number: number, trustedSol: number): MarketToken => ({
  number,
  mint: `mint${number}`,
  pool: `pool${number}`,
  price: { usd: "0.0002", sol: "0.000002" },
  marketCap: amount(50),
  trustedWith: amount(trustedSol),
  pulls: 0,
  lastPullAt: null,
  restartPending: false,
  atMinimum: false,
  trend: null,
  launchedAt: 1_000,
  ownerConfirmed: true,
  presaleTokens: "1",
  connections: 1,
});

const person = (tokenNumber: number, handle: string): KnownPerson => ({
  tokenNumber,
  relation: "connection",
  xHandle: handle,
  benchHandle: handle,
  name: null,
  avatarUrl: null,
});

const tokens = [token(3, 1), token(9, 5), token(12, 2), token(15, 5)];
const people = joinPeople([], [person(12, "lena")]);

describe("a token's connections as its page draws them", () => {
  test("the viewer's own first, then by what each is trusted with, the most first; not live last", () => {
    const circles = connectionCircles({
      numbers: [3, 9, 12, 15, 41],
      mutual: [12],
      people,
      tokens,
    });
    // 12 is the viewer's own; 9 and 15 are trusted with as much, so the lower number first; 41 isn't live.
    expect(circles.map((circle) => circle.number)).toEqual([12, 9, 15, 3, 41]);
  });

  test("each circle: its number, whether it is the viewer's own, the person where the viewer may see them, and what it is trusted with", () => {
    const [lena, nine] = connectionCircles({
      numbers: [9, 12],
      mutual: [12],
      people,
      tokens,
    });
    expect(lena).toEqual({
      number: 12,
      mutual: true,
      person: person(12, "lena"),
      trustedWith: amount(2),
    });
    expect(nine).toEqual({
      number: 9,
      mutual: false,
      person: null,
      trustedWith: amount(5),
    });
  });

  test("several of the viewer's own go by what they are trusted with too", () => {
    const circles = connectionCircles({
      numbers: [3, 9, 12],
      mutual: [3, 12],
      people,
      tokens,
    });
    expect(circles.map((circle) => circle.number)).toEqual([12, 3, 9]);
  });

  test("the viewer themselves first, where they are one of the owner's connections (2026-12-02)", () => {
    const me: KnownPerson = { ...person(70, "mira"), relation: "self" };
    const withMe = joinPeople([], [person(12, "lena"), me]);
    const circles = connectionCircles({
      numbers: [3, 9, 12, 70],
      mutual: [12],
      people: withMe,
      tokens,
    });
    // 70 isn't live and isn't the viewer's connection: first all the same, by their own picture.
    expect(circles.map((circle) => circle.number)).toEqual([70, 12, 9, 3]);
    expect(circles[0].person).toEqual(me);
  });

  test("a number given twice is drawn once; none is none", () => {
    expect(
      connectionCircles({ numbers: [9, 9], mutual: [], people, tokens }).map(
        (circle) => circle.number
      )
    ).toEqual([9]);
    expect(
      connectionCircles({ numbers: [], mutual: [], people, tokens })
    ).toEqual([]);
  });
});
