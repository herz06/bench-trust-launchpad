/**
 * What the Settings page shows of a member's pull keys, worked out from
 * their keys as the chain has them (app/lib/pull/chain.ts:
 * readPullKeysState), from their sign-in passkeys (Bench's list,
 * app/lib/passkeys/settings-client.ts) and from this browser's note of the
 * passkeys it created (client.ts). Pure, so the page only draws it.
 *
 * A pull key is one of the member's sign-in passkeys, registered on-chain
 * as it is (client.ts: `existing`): the page tells which of them are by
 * their public keys. A key the chain holds that is none of them (one made
 * for pulls alone before, or a sign-in passkey removed since) is shown
 * apart, and can be removed from pulls.
 */
import { usablePullKeys, type PullKeysState } from "../pull/client";
import {
  isRemembered,
  MAX_PASSKEYS,
  replacementOf,
  type ExistingPasskey,
  type PasskeyMemory,
  type RememberedPasskey,
} from "./client";
import {
  bytesToHex,
  fromBase64url,
  hexToBytes,
  RECOVERY_DELAY,
} from "./encoding";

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
 * What the removal's pop-up warns of, if anything: `row` is the only one of
 * the rows on this device (made or used in this browser), so the device
 * may hold none of the others. A member whose other passkey is the lost
 * one would then have nothing to pull with until a replacement takes
 * effect.
 */
export function removalWarning(
  panel: { rows: readonly PasskeyRow[] },
  row: PasskeyRow
): string | null {
  const here = panel.rows.filter((candidate) => candidate.here);
  if (!row.here || here.length !== 1) return null;
  return "It is the only one of these passkeys on this device. If you can't use any of the others, you can't pull until a replacement takes effect, 7 days after you start one.";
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

/** One of the member's sign-in passkeys, as the pull-key part matches it with the chain's keys. */
export type SignInPasskey = {
  /** Bench's id of it (app/lib/passkeys/wire.ts: PasskeySummary). */
  id: string;
  /** base64url */
  credentialId: string;
  /** The compressed P-256 key, hex: what the chain holds where it is a pull key. */
  publicKey: string;
  /** What the Passkeys panel calls it: "Passkey 1". */
  label: string;
  /** This browser made it or used it, so this device holds it. */
  here: boolean;
};

export type PullKeyRow = PasskeyRow & {
  /** The sign-in passkey this pull key is; null where it is none of them. */
  signIn: SignInPasskey | null;
};

export type PullKeysPart =
  /** No pull key yet: one of `candidates` can become the first (none: a passkey is made first). */
  | { kind: "none"; candidates: SignInPasskey[] }
  | {
      kind: "set_up";
      /** The keys a pull takes now, in the chain's order, each with the sign-in passkey it is. */
      rows: PullKeyRow[];
      /** More than one: the only pull key can't be removed. */
      canRemove: boolean;
      /** The sign-in passkeys that aren't pull keys: each can be added, or replace the keys. */
      candidates: SignInPasskey[];
      /** Fewer than the four a wallet can have. */
      canAdd: boolean;
      /** None of the sign-in passkeys is a pull key: until one is, the member can't pull. */
      noneOfYours: boolean;
      /**
       * A replacement that waits: when it takes effect (Unix seconds), and
       * the sign-in passkey it puts in place; null where its key is none of
       * them (if the member didn't start it, someone else did).
       */
      replacement: {
        takesEffectAt: number;
        signIn: SignInPasskey | null;
      } | null;
      /**
       * A replacement can be started with one of `candidates`: there is
       * one, and no replacement waits with a passkey of the member's own.
       * (Starting again restarts the 7 days, so one that is theirs is left
       * to run; one that isn't is outrun by theirs.)
       */
      canReplace: boolean;
      /** A replacement's 7 days have passed, since when (Unix seconds); see `PasskeysPanel`. */
      replacedAt: number | null;
    };

const keyHex = (key: Uint8Array) => bytesToHex(key).toLowerCase();

/**
 * The pull-key part of the Settings page: the chain's keys (`state`) beside
 * the member's usable sign-in passkeys (`signIn`, never one that waits).
 */
export function pullKeysPart(
  state: PullKeysState | null,
  signIn: readonly SignInPasskey[],
  remembered: readonly RememberedPasskey[],
  nowMs: number
): PullKeysPart {
  const panel = passkeysPanel(state, remembered, nowMs);
  if (panel.kind === "none" || !state)
    return { kind: "none", candidates: [...signIn] };
  const find = (key: Uint8Array) =>
    signIn.find((passkey) => passkey.publicKey.toLowerCase() === keyHex(key)) ??
    null;
  const rows: PullKeyRow[] = panel.rows.map((row) => {
    const match = find(row.key);
    return {
      ...row,
      label: match?.label ?? "Other passkey",
      here: match ? match.here : row.here,
      signIn: match,
    };
  });
  const candidates = signIn.filter(
    (passkey) => !rows.some((row) => row.signIn?.id === passkey.id)
  );
  const waiting = replacementOf(state, nowMs);
  const replacement = waiting
    ? { takesEffectAt: waiting.takesEffectAt, signIn: find(waiting.key) }
    : null;
  return {
    kind: "set_up",
    rows,
    canRemove: panel.canRemove,
    candidates,
    canAdd: panel.canAdd,
    noneOfYours: rows.every((row) => row.signIn === null),
    replacement,
    canReplace: candidates.length > 0 && !replacement?.signIn,
    replacedAt: panel.replacedAt,
  };
}

/** What client.ts registers for a sign-in passkey: its credential id and key, as bytes. */
export function existingPasskey(passkey: SignInPasskey): ExistingPasskey {
  return {
    credentialId: fromBase64url(passkey.credentialId),
    publicKey: hexToBytes(passkey.publicKey),
  };
}

/**
 * The browser's note of the passkeys it made, with the member's sign-in
 * passkeys beside it: a registered key's approval (client.ts) then offers
 * the sign-in passkeys that are pull keys by name, and knows which of them
 * signed. Only the browser's own note is written to.
 */
export function withSignInPasskeys(
  memory: PasskeyMemory,
  signIn: readonly SignInPasskey[]
): PasskeyMemory {
  return {
    known(wallet) {
      const entries = memory.known(wallet);
      for (const passkey of signIn)
        if (
          !entries.some((entry) => entry.credentialId === passkey.credentialId)
        )
          entries.push({
            credentialId: passkey.credentialId,
            publicKey: passkey.publicKey,
          });
      return entries;
    },
    remember: (wallet, passkey) => memory.remember(wallet, passkey),
  };
}
