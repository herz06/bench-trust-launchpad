import { describe, expect, test } from "bun:test";
import {
  fetchMyHolders,
  holderGroups,
  holdersFailed,
  MyHoldersError,
} from "./holders";

const answering =
  (status: number, body: unknown, calls: RequestInit[] = []) =>
  async (_input: string, init: RequestInit): Promise<Response> => {
    calls.push(init);
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status }
    );
  };

describe("the owner's holders", () => {
  test("read as Bench answers them: a number or a wallet, the amount, and how they came by it", async () => {
    const calls: RequestInit[] = [];
    expect(
      await fetchMyHolders(
        answering(
          200,
          {
            readAt: 1_794_500_000,
            total: 3,
            holders: [
              { party: { tt: 17 }, amount: "120000000", via: "trusted_sale" },
              { party: { wallet: "7T4J…Vn7a" }, amount: "5000", via: "market" },
              { party: { tt: 4 }, amount: "1", via: null },
            ],
          },
          calls
        )
      )
    ).toEqual({
      readAt: 1_794_500_000,
      total: 3,
      holders: [
        { party: { tt: 17 }, amount: "120000000", via: "trusted_sale" },
        { party: { wallet: "7T4J…Vn7a" }, amount: "5000", via: "market" },
        { party: { tt: 4 }, amount: "1", via: null },
      ],
    });
    expect(calls[0]).toMatchObject({ method: "GET", cache: "no-store" });
  });

  test("a refusal keeps its code; an answer that can't be read is an error, not a list", async () => {
    await expect(
      fetchMyHolders(answering(404, { error: { code: "not_live" } }))
    ).rejects.toMatchObject({ code: "not_live", status: 404 });
    for (const body of [
      "not json",
      {},
      { readAt: 1, total: 1 },
      { readAt: 1, total: 1, holders: [{ party: { tt: 1 }, amount: 5 }] },
      { readAt: 1, total: 1, holders: [{ party: {}, amount: "5" }] },
      {
        readAt: 1,
        total: 1,
        holders: [{ party: { tt: 1 }, amount: "5", via: "gift" }],
      },
      { readAt: 1, total: 1, holders: [{ party: { tt: -1 }, amount: "5" }] },
    ]) {
      const error = await fetchMyHolders(answering(200, body)).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(MyHoldersError);
      expect(error).toMatchObject({ code: "request_failed" });
    }
    const unreachable = await fetchMyHolders(async () => {
      throw new TypeError("Failed to fetch");
    }).catch((caught: unknown) => caught);
    expect(unreachable).toMatchObject({ code: "request_failed", status: 0 });
  });

  test("a token not listed yet goes on loading; any other error is a failure to show", async () => {
    const notListed = await fetchMyHolders(
      answering(503, { error: { code: "not_listed" } })
    ).catch((caught: unknown) => caught);
    expect(notListed).toMatchObject({ code: "not_listed", status: 503 });
    expect(holdersFailed(notListed)).toBe(false);
    expect(holdersFailed(undefined)).toBe(false);
    for (const code of ["unavailable", "request_failed", "not_live"])
      expect(holdersFailed(new MyHoldersError(code, 503))).toBe(true);
    expect(holdersFailed(new TypeError("Failed to fetch"))).toBe(true);
  });
});

describe("the owner's holders by group", () => {
  const holders = [
    { party: { tt: 17 }, amount: "300", via: "trusted_sale" as const },
    { party: { wallet: "7T4J…Vn7a" }, amount: "200", via: "market" as const },
    { party: { tt: 4 }, amount: "100", via: "market" as const },
    { party: { tt: 9 }, amount: "50", via: null },
  ];

  test("connections are the numbers the owner's list names as connected; everyone else bought on the market", () => {
    const connected = new Set([17, 9]);
    const groups = holderGroups(holders, (tt) => connected.has(tt));
    expect(groups.all).toEqual(holders);
    expect(groups.connections.map((h) => h.party)).toEqual([
      { tt: 17 },
      { tt: 9 },
    ]);
    expect(groups.market.map((h) => h.party)).toEqual([
      { wallet: "7T4J…Vn7a" },
      { tt: 4 },
    ]);
    // Every holder is in exactly one of the two groups, in the list's order.
    expect(groups.connections.length + groups.market.length).toBe(
      holders.length
    );
  });

  test("how a holder came by their tokens doesn't decide the group", () => {
    const groups = holderGroups(holders, (tt) => tt === 4);
    expect(groups.connections.map((h) => h.party)).toEqual([{ tt: 4 }]);
    expect(groups.market.map((h) => h.party)).toContainEqual({ tt: 17 });
  });

  test("until the owner's list has come, nobody is put in either group", () => {
    const groups = holderGroups(holders, null);
    expect(groups.all).toEqual(holders);
    expect(groups.connections).toEqual([]);
    expect(groups.market).toEqual([]);
  });
});
