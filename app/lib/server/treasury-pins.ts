import { address, type Address } from "@solana/kit";
import type { Cluster } from "./env";

/**
 * Bench's treasury on each cluster, pinned here (the verification round's
 * N-05): the trade config names it to the browser (GET /api/trade/config),
 * and a trade names the treasury's wrapped-SOL account as its referral
 * account (app/lib/trade/referral.ts), where Bench's share of the trading
 * fee goes. Until now the browser read the treasury from Bench's settings
 * on the chain, through the browser's RPC, which could answer one of its
 * own and take the share.
 *
 * - **devnet:** Bench's devnet treasury, set by `scripts/set-treasury.ts`
 *   (docs/docs-index.md, step 6). A new `set_treasury` there means a new
 *   pin here.
 * - **localnet:** `"chain"`: a local chain's admin sets a treasury of its
 *   own on each machine, and its RPC is this machine's, so the page reads
 *   it from the settings there, as before.
 * - **mainnet:** the vault of Bench's Squads multisig (2 of 3; the same
 *   vault is the program's admin and its upgrade authority), pinned
 *   2026-11-30 after it was read on mainnet: vault 0 of its multisig
 *   account, a system account, with no outside authority over the
 *   multisig's settings. The admin sets the same address on the chain
 *   (`set_treasury`) and the read-back compares the two
 *   (scripts/checks/settings.ts).
 *
 * Every cluster must be named, so a cluster added to `CLUSTERS` doesn't
 * compile until its treasury is pinned.
 */
export const TREASURY_PINS: Record<Cluster, Address | "chain"> = {
  localnet: "chain",
  devnet: address("EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR"),
  mainnet: address("8dmKfrwCtjBiDE2dfoEUTEhWh6P8kq7FV3PHeB5bMG83"),
};
