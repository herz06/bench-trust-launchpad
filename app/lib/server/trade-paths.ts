import type { Cluster } from "./env";

/**
 * Which way each cluster sends a large trade (docs/creator-withdrawal-model.md,
 * Fees: large trades): `jito`, privately from the member's browser, or
 * `plain`, through the browser's RPC like every other trade. Jito runs on
 * mainnet and testnet only, so mainnet's way is `jito` (since 2026-11-30,
 * when mainnet became a cluster of the app). Every cluster must be named,
 * so a cluster added to `CLUSTERS` doesn't compile until its way is decided
 * here.
 */
export const TRADE_PATHS: Record<Cluster, "plain" | "jito"> = {
  localnet: "plain",
  devnet: "plain",
  mainnet: "jito",
};
