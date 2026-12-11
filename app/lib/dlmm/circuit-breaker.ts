/**
 * Meteora's switch over the whole of DLMM Pro (0.2.0's circuit breaker):
 * Meteora's operators can switch groups of DLMM Pro's actions off for every
 * pool at once, and DLMM Pro then refuses each instruction that needs a
 * group that is off (`ActionDisabled`, 6053). It sits beside a pool's own
 * pause (pool.ts: dlmmPoolPaused), which one pool's status holds.
 *
 * The switch is DLMM Pro's `CircuitBreaker` account at its pool authority
 * (DLMM_POOL_AUTHORITY_ADDRESS), 72 bytes: its discriminator, the groups
 * switched off as a bitmask (a u64 at 8; a set bit is a group off), the
 * count of its changes (a u64 at 16) and padding (anchor/idls/
 * dlmm_pro.json). Until Meteora creates it, nothing is off: the address
 * holds no account of DLMM Pro's, and DLMM Pro reads it so (as does the
 * SDK's `isActionEnabled`).
 *
 * The groups are the SDK's `ActionGroup`. What each of Bench's actions needs
 * was measured against DLMM Pro 0.2.0 with a stand-in operator, one group
 * off at a time (anchor/programs/bench/tests/dlmm_outsiders.rs:
 * meteora_s_switch_stops_exactly_what_needs_the_group_it_names): an action
 * is refused exactly while one of the groups it needs is off.
 *
 * No server-only code: it runs in a browser.
 */
import type { Address } from "@solana/kit";
import {
  CIRCUIT_BREAKER_DISCRIMINATOR,
  DLMM_ACTION_DISABLED,
  DLMM_PRO_PROGRAM_ADDRESS,
  hasDiscriminator,
} from "./program";

/** DLMM Pro's action groups, by their bit in the switch (the SDK's `ActionGroup`). */
export const DLMM_ACTION_GROUP = {
  swap: 0,
  addLiquidity: 1,
  removeLiquidity: 2,
  openLimitOrder: 3,
  closeLimitOrder: 4,
  claimFee: 5,
  claimReward: 6,
  positionManagement: 7,
  rewardManagement: 8,
  createPool: 9,
  maintenance: 10,
} as const;

export type DlmmActionGroup =
  (typeof DLMM_ACTION_GROUP)[keyof typeof DLMM_ACTION_GROUP];

const G = DLMM_ACTION_GROUP;

/** What each of Bench's actions on DLMM Pro needs switched on (see the top of this file). */
export const DLMM_ACTION_NEEDS = {
  /** A member's buy or sale. */
  trade: [G.swap],
  /** The launch's first step, `dlmm_create_pool`. */
  launchFirstStep: [G.addLiquidity, G.createPool],
  /** The launch's second step, `dlmm_launch`. */
  launchSecondStep: [G.swap, G.addLiquidity, G.removeLiquidity],
  /** The owner's claim of their fees, `dlmm_claim_fees`. */
  claim: [G.claimFee, G.maintenance],
  /** Bench's collection of its half, `dlmm_collect_fees`. */
  collection: [G.claimFee, G.maintenance],
  /** The owner's pull, `dlmm_withdraw_all`. */
  pull: [
    G.swap,
    G.addLiquidity,
    G.removeLiquidity,
    G.openLimitOrder,
    G.closeLimitOrder,
    G.claimFee,
    G.maintenance,
  ],
} as const satisfies Record<string, readonly DlmmActionGroup[]>;

export type DlmmBenchAction = keyof typeof DLMM_ACTION_NEEDS;

/** The account's size: discriminator, bitmask, count, six u64 of padding. */
export const DLMM_CIRCUIT_BREAKER_SIZE = 72;

/**
 * The groups Meteora's switch has off, as its bitmask, read from what lies
 * at DLMM Pro's pool authority: 0 where nothing of DLMM Pro's is there yet
 * (nothing is off until Meteora creates the switch). Null for an account of
 * DLMM Pro's there that isn't the switch as 0.2.0 lays it out: what is off
 * can't be told, and the caller goes on as if nothing were (DLMM Pro's own
 * refusal, 6053, then has its words).
 */
export function dlmmSwitchedOff(
  account: { owner: Address; data: Uint8Array } | null
): bigint | null {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return 0n;
  if (
    account.data.length !== DLMM_CIRCUIT_BREAKER_SIZE ||
    !hasDiscriminator(account.data, CIRCUIT_BREAKER_DISCRIMINATOR)
  )
    return null;
  return new DataView(
    account.data.buffer,
    account.data.byteOffset,
    account.data.byteLength
  ).getBigUint64(8, true);
}

/**
 * Whether Meteora's switch has a group `action` needs off (`switchedOff`
 * from `dlmmSwitchedOff`; null, an unreadable switch, counts as nothing
 * off).
 */
export function isDlmmActionSwitchedOff(
  switchedOff: bigint | null,
  action: DlmmBenchAction
): boolean {
  if (switchedOff === null) return false;
  return DLMM_ACTION_NEEDS[action].some(
    (group) => (switchedOff >> BigInt(group)) & 1n
  );
}

/**
 * Whether a simulation's logs show DLMM Pro refusing an action because
 * Meteora's switch has a group it needs off: `ActionDisabled`, by its name
 * and its number together, as Anchor logs them. The number alone is also
 * Bench's own `LaunchSettingsNotSet` (both 6053), so logs without the name,
 * or none, never count.
 */
export function loggedActionDisabled(
  logs: readonly string[] | null | undefined
): boolean {
  return (logs ?? []).some((line) =>
    line.includes(
      `Error Code: ActionDisabled. Error Number: ${DLMM_ACTION_DISABLED}.`
    )
  );
}
