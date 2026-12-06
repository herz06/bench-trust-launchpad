import { describe, expect, test } from "bun:test";
import type { KnownPerson } from "../identity/types";
import type {
  MarketAmount,
  MarketMapPayload,
  MarketToken,
  MarketTokensPayload,
} from "../market/types";
import { joinPeople } from "../people/join";
import { mapCard, mapModel, STATUS_LABEL, type MapPoint } from "./model";

/**
 * The Map tab's points, lines, sizes and cards (model.ts) from the three
 * sources a page joins: who is drawn by picture for whom (the Trade page's
 * rule), what a token in its sale and a member without a token look like,
 * a token whose owner isn't confirmed, and the sizes.
 */

const amount = (sol: number, usd: number | null = sol * 100): MarketAmount => ({
  usd: usd === null ? null : String(usd),
  sol: sol.toFixed(9),
  lamports: String(BigInt(Math.round(sol * 1e9))),
});

const token = (
  number: number,
  trustedSol: number,
  more: Partial<MarketToken> = {}
): MarketToken => ({
  number,
  mint: `mint${number}`,
  pool: `pool${number}`,
  price: { usd: "0.0002", sol: "0.000002" },
  marketCap: amount(60),
  trustedWith: amount(trustedSol),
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
  avatarUrl: `https://pbs.twimg.com/profile_images/1/${handle}_normal.jpg`,
});

/**
 * TT 6 (mira, public: she pulled) and TT 12 (lena) are live; TT 13 is live
 * with an owner Bench hasn't confirmed; TT 31 (olga) is in its trusted
 * sale; 40 and 41 are members whose tokens aren't open yet.
 */
const MAP: MarketMapPayload = {
  readAt: 1_764_756_000,
  tokens: [
    { number: 6, mint: "mint6", live: true, ownerConfirmed: true },
    { number: 12, mint: "mint12", live: true, ownerConfirmed: true },
    { number: 13, mint: "mint13", live: true, ownerConfirmed: false },
    { number: 31, mint: "mint31", live: false, ownerConfirmed: true },
  ],
  links: [
    [6, 12],
    [12, 31],
    [12, 40],
    [31, 40],
    [40, 41],
  ],
  complete: true,
};

/** Trusted with: TT 6 400 SOL, TT 12 100 SOL, TT 13 nothing. */
const MARKET: MarketTokensPayload = {
  readAt: 1_764_756_002,
  solUsd: { usd: 100, asOf: 1_764_756_000, stale: false },
  chart: "none",
  tokens: [
    token(6, 400, {
      trend: { change24hPct: 12.34, volume24hUsd: 5_000, spark7d: null },
    }),
    token(12, 100),
    token(13, 0, { ownerConfirmed: false }),
  ],
};

/** What a signed-out visitor may see: the public profiles. */
const PUBLIC = [person(6, "pulled", "mira"), person(13, "published", "otto")];
/** What lena (TT 12) sees besides: herself and her connections. */
const LENAS = [
  person(12, "self", "lena"),
  person(6, "connection", "mira"),
  person(31, "connection", "olga"),
  person(40, "connection", "nils"),
];

const modelFor = (
  viewer: number | null,
  people: KnownPerson[],
  market: MarketTokensPayload | null = MARKET
) =>
  mapModel({
    map: MAP,
    market,
    people: joinPeople(PUBLIC, people),
    viewer,
  });

const pointOf = (points: MapPoint[], number: number) =>
  points.find((point) => point.number === number)!;
const pictured = (points: MapPoint[]) =>
  points.filter((point) => point.person).map((point) => point.number);

describe("the map's points and lines", () => {
  test("every token and every member with a line, once, the lowest number first; a token is live or in its sale, a member without one has no address", () => {
    const { points, tokens } = modelFor(null, []);
    expect(
      points.map(({ number, kind, mint }) => [number, kind, mint])
    ).toEqual([
      [6, "live", "mint6"],
      [12, "live", "mint12"],
      [13, "live", "mint13"],
      [31, "sale", "mint31"],
      [40, "none", null],
      [41, "none", null],
    ]);
    expect(tokens).toBe(4);
  });

  test("the key's counts: the points of each kind, and the largest trusted-with on the map as the figures give it", () => {
    const { counts, largest } = modelFor(null, []);
    expect(counts).toEqual({ live: 3, sale: 1, none: 2 });
    // TT 6, trusted with 400 SOL: the largest circle.
    expect(largest).toEqual(MARKET.tokens[0].trustedWith);
    // Before the figures have come, and where no token is trusted with
    // anything, there is no largest to name.
    expect(modelFor(null, [], null).largest).toBeNull();
    expect(
      modelFor(null, [], {
        ...MARKET,
        tokens: [token(6, 0), token(12, 0)],
      }).largest
    ).toBeNull();
  });

  test("signed out: only the public profiles are drawn by picture, and never on a token whose owner isn't confirmed", () => {
    const { points } = modelFor(null, []);
    // Otto published his profile, but TT 13's owner isn't confirmed: no
    // page puts him to that token.
    expect(pictured(points)).toEqual([6]);
    expect(pointOf(points, 6).label).toBe("TT 6 (@mira)");
    expect(pointOf(points, 13).label).toBe("TT 13");
    expect(points.every((point) => !point.self)).toBe(true);
  });

  test("signed in: the member and their connections by picture too, their own point marked, their own lines marked", () => {
    const { points, lines } = modelFor(12, LENAS);
    expect(pictured(points)).toEqual([6, 12, 31, 40]);
    expect(pointOf(points, 12).self).toBe(true);
    expect(pointOf(points, 12).label).toBe("TT 12 (@lena)");
    // A member without a token is drawn by picture where the viewer may
    // see them: the number is theirs.
    expect(pointOf(points, 40).label).toBe("TT 40 (@nils)");
    expect(lines).toEqual([
      { from: 6, to: 12, mine: true },
      { from: 12, to: 31, mine: true },
      { from: 12, to: 40, mine: true },
      { from: 31, to: 40, mine: false },
      { from: 40, to: 41, mine: false },
    ]);
  });

  test("sizes: the square root of trusted-with over the largest's; the smallest for nothing, for a token in its sale and for a member without a token", () => {
    const { points } = modelFor(null, []);
    expect(pointOf(points, 6).size).toBe(1);
    // A quarter of the largest: half as far up the scale.
    expect(pointOf(points, 12).size).toBeCloseTo(0.5, 12);
    for (const number of [13, 31, 40, 41])
      expect(pointOf(points, number).size).toBe(0);
  });

  test("before the live tokens' figures have come: every point at the smallest size, and the lines all the same", () => {
    const { points, lines } = modelFor(null, [], null);
    expect(points.every((point) => point.size === 0)).toBe(true);
    expect(points.map((point) => point.kind)).toEqual([
      "live",
      "live",
      "live",
      "sale",
      "none",
      "none",
    ]);
    expect(lines).toHaveLength(5);
  });

  test("a token that launched since the map was read is live as soon as the figures say so; one the map doesn't have yet is drawn too", () => {
    const { points } = mapModel({
      map: MAP,
      market: {
        ...MARKET,
        tokens: [...MARKET.tokens, token(31, 25), token(50, 0)],
      },
      people: joinPeople([], []),
      viewer: null,
    });
    expect(pointOf(points, 31).kind).toBe("live");
    expect(pointOf(points, 31).size).toBe(Math.sqrt(25 / 400));
    expect(pointOf(points, 50).kind).toBe("live");
  });

  test("figures under another token's address are not this token's", () => {
    const { points } = mapModel({
      map: MAP,
      market: { ...MARKET, tokens: [token(12, 100, { mint: "other" })] },
      people: joinPeople([], []),
      viewer: null,
    });
    expect(pointOf(points, 12).token).toBeNull();
    expect(pointOf(points, 12).mint).toBe("mint12");
  });

  test("a cut list of connections says so", () => {
    expect(modelFor(null, []).complete).toBe(true);
    expect(
      mapModel({
        map: { ...MAP, complete: false },
        market: MARKET,
        people: joinPeople([], []),
        viewer: null,
      }).complete
    ).toBe(false);
  });
});

describe("a point's card", () => {
  test("a live token: its price, market cap and 24h change in the Trade page's formats, and its address", () => {
    const { points } = modelFor(12, LENAS);
    expect(mapCard(pointOf(points, 6))).toEqual({
      heading: "TT 6 (@mira)",
      status: "live",
      figures: [
        { label: "Price", value: "$0.000200" },
        { label: "Market cap", value: "$6,000" },
        { label: "24h", value: "+12.3%", tone: "up" },
        // What its circle's size shows.
        { label: "Trusted with", value: "$40.0K" },
      ],
      note: null,
      mint: "mint6",
    });
    // Without a 24h figure (devnet): "—".
    expect(mapCard(pointOf(points, 12)).figures?.[2]).toEqual({
      label: "24h",
      value: "—",
    });
  });

  test("in SOL where there is no rate", () => {
    const { points } = mapModel({
      map: MAP,
      market: {
        ...MARKET,
        solUsd: null,
        tokens: [
          token(6, 400, {
            price: { usd: null, sol: "0.000002" },
            marketCap: amount(60, null),
            trustedWith: amount(400, null),
          }),
        ],
      },
      people: joinPeople([], []),
      viewer: null,
    });
    const figures = mapCard(pointOf(points, 6)).figures!;
    expect(figures[0].value).not.toContain("$");
    expect(figures[1].value).toContain("SOL");
    expect(figures[3]).toEqual({ label: "Trusted with", value: "400 SOL" });
  });

  test('a token in its sale: no figures, its pill says "Trusted Sale"; a member without a token: "No token yet" and no address', () => {
    const { points } = modelFor(12, LENAS);
    expect(mapCard(pointOf(points, 31))).toEqual({
      heading: "TT 31 (@olga)",
      status: "sale",
      figures: null,
      note: null,
      mint: "mint31",
    });
    expect(mapCard(pointOf(points, 41))).toEqual({
      heading: "TT 41",
      status: "none",
      figures: null,
      note: null,
      mint: null,
    });
    expect(STATUS_LABEL).toEqual({
      live: "Live",
      sale: "Trusted Sale",
      none: "No token yet",
    });
  });

  test('a live token whose figures haven\'t come: "…"', () => {
    const { points } = modelFor(null, [], null);
    expect(mapCard(pointOf(points, 6))).toEqual({
      heading: "TT 6 (@mira)",
      status: "live",
      figures: null,
      note: "…",
      mint: "mint6",
    });
  });
});
