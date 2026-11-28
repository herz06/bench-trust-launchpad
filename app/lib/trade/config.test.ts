import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { fetchTradeConfig, TradeConfigError } from "./config";

/** A route that answers `body` with `status`, and writes down what it was asked. */
function route(body: unknown, status = 200) {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (input: string) => {
      asked.push(input);
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

/** Bench's devnet treasury, as the route pins it (app/lib/server/treasury-pins.ts). */
const DEVNET_TREASURY = address("EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR");

const GOOD = {
  cluster: "devnet",
  rpcUrl: "https://api.devnet.solana.com",
  programId: BENCH_PROGRAM_ADDRESS,
  treasury: DEVNET_TREASURY,
  protection: null,
};
/** Some other program: the System Program. */
const ANOTHER_PROGRAM = "11111111111111111111111111111111";

describe("what a browser needs to trade", () => {
  test("the cluster, the browser's RPC and Bench's program, from the config route", async () => {
    const config = route(GOOD);
    expect(await fetchTradeConfig(config)).toEqual(GOOD);
    expect(config.asked).toEqual(["/api/trade/config"]);
  });

  test("nothing else of the answer is passed on", async () => {
    expect(
      await fetchTradeConfig(route({ ...GOOD, referralAccount: "x", more: 1 }))
    ).toEqual(GOOD);
  });

  test("the treasury is the route's pin, never the chain's word; a local chain alone reads its own (N-05)", async () => {
    expect((await fetchTradeConfig(route(GOOD))).treasury).toBe(
      DEVNET_TREASURY
    );
    expect(
      (
        await fetchTradeConfig(
          route({ ...GOOD, cluster: "localnet", treasury: "chain" })
        )
      ).treasury
    ).toBe("chain");
    for (const answer of [
      { ...GOOD, treasury: "chain" },
      { ...GOOD, cluster: "mainnet", treasury: "chain" },
      { ...GOOD, treasury: undefined },
      { ...GOOD, treasury: null },
      { ...GOOD, treasury: "not an address" },
      { ...GOOD, treasury: 7 },
      { ...GOOD, treasury: [DEVNET_TREASURY] },
    ]) {
      const refused = await fetchTradeConfig(route(answer)).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(TradeConfigError);
    }
  });

  test("an answer that names another program is refused: a trade believes the records of the program this page was built with", async () => {
    for (const programId of [
      ANOTHER_PROGRAM,
      // A program the page doesn't know, well formed.
      "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "",
      null,
      undefined,
      7,
      [BENCH_PROGRAM_ADDRESS],
      ` ${BENCH_PROGRAM_ADDRESS}`,
      BENCH_PROGRAM_ADDRESS.toLowerCase(),
    ]) {
      const refused = await fetchTradeConfig(
        route({ ...GOOD, programId })
      ).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(TradeConfigError);
    }
  });

  test("an answer without a cluster or an RPC is refused", async () => {
    for (const body of [
      { ...GOOD, cluster: undefined },
      { ...GOOD, rpcUrl: undefined },
      { ...GOOD, rpcUrl: 7 },
      {},
    ]) {
      const refused = await fetchTradeConfig(route(body)).catch(
        (error: unknown) => error
      );
      expect(refused).toBeInstanceOf(TradeConfigError);
    }
  });

  test("a route that answers with an error is told with its status, and its body isn't read as a config", async () => {
    const refused = await fetchTradeConfig(route(GOOD, 503)).catch(
      (error: unknown) => error
    );
    expect(refused).toBeInstanceOf(TradeConfigError);
    expect((refused as TradeConfigError).status).toBe(503);
    expect((refused as TradeConfigError).message).toBe(
      "Could not load what trading needs (503)"
    );
  });

  test("a tip band within the page's own limits is taken, as lamports", async () => {
    expect(
      await fetchTradeConfig(
        route({
          ...GOOD,
          protection: { tipLowLamports: 10_000, tipHighLamports: 90_000 },
        })
      )
    ).toEqual({
      ...GOOD,
      protection: { tipLowLamports: 10_000n, tipHighLamports: 90_000n },
    });
  });

  test("a band outside the page's limits, upside down or not whole numbers means the normal way", async () => {
    for (const protection of [
      { tipLowLamports: 999, tipHighLamports: 90_000 },
      { tipLowLamports: 10_000, tipHighLamports: 500_001 },
      { tipLowLamports: 90_000, tipHighLamports: 10_000 },
      { tipLowLamports: 10_000.5, tipHighLamports: 90_000 },
      { tipLowLamports: "10000", tipHighLamports: "90000" },
      "jito",
      [],
    ])
      expect(
        (await fetchTradeConfig(route({ ...GOOD, protection }))).protection
      ).toBeNull();
  });
});
