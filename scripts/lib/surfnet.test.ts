/**
 * surfnet.ts's address math for Bench's config, which the end-to-end tests
 * create on a local surfnet: config 3031 of the program's PDA is the
 * address Meteora gave Bench on mainnet and devnet, and the one the
 * recorded launches were created through. No network:
 *   bun test --conditions=react-server scripts/lib/surfnet.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address } from "@solana/kit";
import { findDlmmPoolCreatorAddress } from "../../app/lib/dlmm/bench-addresses";
import { RECORDED_DLMM_CONFIG } from "../../app/lib/server/test-dlmm-launch";
import {
  BENCH_DLMM_CONFIG_INDEX,
  findDlmmDynamicConfigAddress,
} from "./surfnet";

describe("Bench's config on a surfnet", () => {
  test("config 3031 of the program's PDA: the address of Bench's config on mainnet and devnet, which the recorded launches were created through", async () => {
    const config = await findDlmmDynamicConfigAddress(
      await findDlmmPoolCreatorAddress(),
      BENCH_DLMM_CONFIG_INDEX
    );
    expect(config).toBe(
      address("DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2")
    );
    expect(config).toBe(RECORDED_DLMM_CONFIG);
    // Another number, or another program's PDA, is another config.
    expect(
      await findDlmmDynamicConfigAddress(await findDlmmPoolCreatorAddress(), 0n)
    ).not.toBe(config);
  });
});
