import { describe, expect, test } from "bun:test";
import { CLUSTERS } from "./env";
import { TRADE_PATHS } from "./trade-paths";

describe("which way each cluster sends a large trade", () => {
  test("every cluster is named, and no other", () => {
    expect(Object.keys(TRADE_PATHS).sort()).toEqual([...CLUSTERS].sort());
  });

  test("localnet and devnet send every trade the normal way: Jito doesn't run there", () => {
    expect(TRADE_PATHS.localnet).toBe("plain");
    expect(TRADE_PATHS.devnet).toBe("plain");
  });

  test("mainnet sends a large trade privately, through Jito", () => {
    expect(TRADE_PATHS.mainnet).toBe("jito");
  });
});
