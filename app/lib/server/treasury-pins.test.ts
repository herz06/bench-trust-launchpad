import { describe, expect, test } from "bun:test";
import "./test-env";
import { GET } from "../../api/trade/config/route";
import { CLUSTERS } from "./env";
import { TREASURY_PINS } from "./treasury-pins";

/**
 * Bench's treasury, pinned per cluster in the code and served by the trade
 * config (the verification round's N-05): the browser never takes the
 * referral account's owner from its RPC's answer.
 */
describe("the treasury, pinned per cluster", () => {
  test("devnet's is Bench's devnet treasury, mainnet's the vault of Bench's Squads multisig; a local chain's is read from its own settings", () => {
    expect({ ...TREASURY_PINS } as Record<string, string>).toEqual({
      localnet: "chain",
      devnet: "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR",
      // Vault 0 of the multisig, read on mainnet 2026-11-30 (2 of 3).
      mainnet: "8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83",
    });
  });

  test("every cluster is named, and no other; only a local chain's treasury is read from the chain", () => {
    expect(Object.keys(TREASURY_PINS).sort()).toEqual([...CLUSTERS].sort());
    for (const cluster of CLUSTERS)
      expect(TREASURY_PINS[cluster] === "chain").toBe(cluster === "localnet");
  });

  test("the trade config serves the pin of the server's cluster", async () => {
    // The tests' settings are a local chain's (test-env.ts).
    const response = await GET();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      cluster: string;
      treasury: unknown;
    };
    expect(body.cluster).toBe("localnet");
    expect(body.treasury).toBe("chain");
  });
});
