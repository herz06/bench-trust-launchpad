import { describe, expect, test } from "bun:test";
import { fetchMyHolders, MyHoldersError } from "./holders";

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
});
