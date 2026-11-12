/**
 * What the Settings page shows of a member's passkeys, worked out from
 * their keys as the chain has them (app/lib/pull/chain.ts:
 * readPullKeysState) and from this browser's note of the passkeys it
 * created (client.ts). Pure, so the page only draws it.
 */
import { usablePullKeys, type PullKeysState } from "../pull/client";
import {
  isRemembered,
  MAX_PASSKEYS,
  replacementOf,
  type RememberedPasskey,
} from "./client";
import { bytesToHex, RECOVERY_DELAY } from "./encoding";

export type PasskeyRow = {
  /** The compressed P-256 key, as the program stores it. */
  key: Uint8Array;
  /** "Passkey 1", "Passkey 2": the order the chain has them in. */
  label: string;
  /** The key's first and last characters, in hex: what tells two apart. */
  mark: string;
  /** This browser created it, so this device holds it. */
  here: boolean;
};

export type PasskeysPanel =
  /** None is set up: the first one can be. */
  | { kind: "none" }
  | {
      kind: "set_up";
      rows: PasskeyRow[];
      /** Fewer than the four a wallet can have. */
      canAdd: boolean;
      /** More than one: the only passkey can't be removed. */
      canRemove: boolean;
      /** A replacement that waits, and when it takes effect (Unix seconds). */
      replacement: { takesEffectAt: number } | null;
      /**
       * A replacement's 7 days have passed: the passkey shown is the
       * replacement and the only one, since when (Unix seconds). The chain
       * still lists the old ones until the keys are next used.
       */
      replacedAt: number | null;
    };

/**
 * What the removal's pop-up warns of, if anything: `row` is the only
 * passkey this browser made, so the device may hold none of the others.
 * A member whose other passkey is the lost one would then have nothing to
 * pull with until a replacement takes effect.
 */
export function removalWarning(
  panel: Extract<PasskeysPanel, { kind: "set_up" }>,
  row: PasskeyRow
): string | null {
  const madeHere = panel.rows.filter((candidate) => candidate.here);
  if (!row.here || madeHere.length !== 1) return null;
  return "This is the only passkey this browser made. If you can't use any of your other passkeys, you can't pull until a replacement takes effect, 7 days after you start one.";
}

/** A key's mark: its first eight and last six hex characters. */
export function passkeyMark(key: Uint8Array): string {
  const hex = bytesToHex(key);
  return `${hex.slice(0, 8)}…${hex.slice(-6)}`;
}

export function passkeysPanel(
  state: PullKeysState | null,
  remembered: readonly RememberedPasskey[],
  nowMs: number
): PasskeysPanel {
  if (!state) return { kind: "none" };
  const keys = usablePullKeys(state, BigInt(Math.floor(nowMs / 1000)));
  if (keys.length === 0) return { kind: "none" };
  const replacement = replacementOf(state, nowMs);
  const replaced = state.recoveryStartedAt !== 0n && replacement === null;
  return {
    kind: "set_up",
    rows: keys.map((key, index) => ({
      key,
      label: `Passkey ${index + 1}`,
      mark: passkeyMark(key),
      here: isRemembered(remembered, key),
    })),
    canAdd: keys.length < MAX_PASSKEYS,
    canRemove: keys.length > 1,
    replacement: replacement
      ? { takesEffectAt: replacement.takesEffectAt }
      : null,
    replacedAt: replaced
      ? Number(state.recoveryStartedAt) + RECOVERY_DELAY
      : null,
  };
}
