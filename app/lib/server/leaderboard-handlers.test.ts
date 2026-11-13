import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { RankedWallet } from "./leaderboard";
import {
  handleLeaderboard,
  handleLeaderboardValues,
  LEADERBOARD_MAX_AGE_SECONDS,
  type LeaderboardDependencies,
} from "./leaderboard-handlers";
import type { LeaderboardRead } from "./leaderboard-runtime";

const ALICE = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BOB = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;

/** 30 wallets, the most first; the first owns TT 9, whose token is live. */
const rows: RankedWallet[] = Array.from({ length: 30 }, (_, index) => ({
  rank: index + 1,
  wallet: (index === 0
    ? ALICE
    : index === 1
      ? BOB
      : `${index}`.padStart(32, "1")) as Address,
  tt: index === 0 ? 9 : null,
  lamports: BigInt(30 - index) * 1_000_000_000n,
  trustedWithLamports: index === 0 ? 250_000_000n : null,
}));
const ranking: LeaderboardRead = {
  readAt: 1_800_000_000,
  rows,
  complete: true,
  storedSince: null,
};

const deps = (
  more: Partial<LeaderboardDependencies> = {}
): LeaderboardDependencies => ({
  ranking: async () => ranking,
  solUsd: async () => ({ usd: 100, asOf: 1_800_000_000, stale: false }),
  ...more,
});
/** As the route passes them: what the request's query names, null where it doesn't. */
const named = (query: string) => {
  const params = new URL(`http://bench.test/api/market/leaderboard${query}`)
    .searchParams;
  return { offset: params.get("offset"), limit: params.get("limit") };
};
const page = (query = "") => handleLeaderboard(deps(), named(query));

describe("GET /api/market/leaderboard", () => {
  test("a page of the ranking, 25 by default, kept 15 seconds by anyone; a row is a wallet with its TT number and figures, nothing else", async () => {
    const response = await page();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      `public, max-age=${LEADERBOARD_MAX_AGE_SECONDS}, s-maxage=${LEADERBOARD_MAX_AGE_SECONDS}`
    );
    const body = await response.json();
    expect(body.total).toBe(30);
    expect(body.rows).toHaveLength(25);
    expect(body.readAt).toBe(1_800_000_000);
    expect(body.complete).toBe(true);
    expect(body.storedSince).toBeNull();
    expect(Object.keys(body.rows[0]).sort()).toEqual(
      ["rank", "trustedWith", "tt", "value", "wallet"].sort()
    );
    expect(body.rows[0]).toEqual({
      rank: 1,
      wallet: ALICE,
      tt: 9,
      value: { usd: "3000.00", sol: "30.000000000", lamports: "30000000000" },
      trustedWith: {
        usd: "25.0000",
        sol: "0.250000000",
        lamports: "250000000",
      },
    });
    expect(body.rows[1]).toMatchObject({
      wallet: BOB,
      tt: null,
      trustedWith: null,
    });
  });

  test("an offset and a limit; past the end, no rows", async () => {
    const body = await (await page("?offset=25&limit=10")).json();
    expect(body.rows.map((row: { rank: number }) => row.rank)).toEqual([
      26, 27, 28, 29, 30,
    ]);
    const after = await (await page("?offset=30")).json();
    expect(after.rows).toEqual([]);
  });

  test("an offset or a limit that isn't one: 400, kept by nobody", async () => {
    for (const query of [
      "?offset=-1",
      "?offset=abc",
      "?offset=007",
      "?limit=0",
      "?limit=101",
      "?limit=1.5",
    ]) {
      const response = await page(query);
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect((await page("?limit=100")).status).toBe(200);
  });

  test("without a rate, the figures in SOL alone; a rate that fails only takes the dollars away", async () => {
    const response = await handleLeaderboard(
      deps({ solUsd: async () => Promise.reject(new Error("no rate")) }),
      named("")
    );
    const body = await response.json();
    expect(body.solUsd).toBeNull();
    expect(body.rows[0].value.usd).toBeNull();
    expect(body.rows[0].value.lamports).toBe("30000000000");
  });

  test("no ranking to serve: 503, kept by nobody", async () => {
    const response = await handleLeaderboard(
      deps({ ranking: async () => null }),
      named("")
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("GET /api/market/leaderboard/values", () => {
  test("every ranked wallet's worth in lamports, the most first, and no wallet: kept 15 seconds by anyone", async () => {
    const response = await handleLeaderboardValues(deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      `public, max-age=${LEADERBOARD_MAX_AGE_SECONDS}, s-maxage=${LEADERBOARD_MAX_AGE_SECONDS}`
    );
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(["readAt", "values"]);
    expect(body.readAt).toBe(1_800_000_000);
    expect(body.values).toHaveLength(30);
    expect(body.values.slice(0, 3)).toEqual([
      "30000000000",
      "29000000000",
      "28000000000",
    ]);
    expect(JSON.stringify(body)).not.toContain(ALICE);
    expect(JSON.stringify(body)).not.toContain(BOB);
  });

  test("no ranking: 503, kept by nobody", async () => {
    const response = await handleLeaderboardValues(
      deps({ ranking: async () => null })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
