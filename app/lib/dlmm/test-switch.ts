/**
 * For tests: Meteora's switch over the whole of DLMM Pro, as DLMM Pro 0.2.0
 * writes it at its pool authority (circuit-breaker.ts), and the groups of
 * actions to switch off in it. No network.
 */
import {
  DLMM_ACTION_GROUP,
  DLMM_CIRCUIT_BREAKER_SIZE,
  type DlmmActionGroup,
} from "./circuit-breaker";
import { CIRCUIT_BREAKER_DISCRIMINATOR } from "./program";

/** The switch's data with `off` as its bitmask, after `changes` changes. */
export function meteorasSwitchData(off: bigint, changes = 1n): Uint8Array {
  const data = new Uint8Array(DLMM_CIRCUIT_BREAKER_SIZE);
  data.set(CIRCUIT_BREAKER_DISCRIMINATOR, 0);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, off, true);
  view.setBigUint64(16, changes, true);
  return data;
}

/** The bitmask with `groups` off. */
export function groupsOff(...groups: DlmmActionGroup[]): bigint {
  return groups.reduce((off, group) => off | (1n << BigInt(group)), 0n);
}

/** Every group DLMM Pro 0.2.0 names, off. */
export const ALL_GROUPS_OFF = groupsOff(
  ...(Object.values(DLMM_ACTION_GROUP) as DlmmActionGroup[])
);
