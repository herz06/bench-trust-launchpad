/**
 * What the Settings page shows of a member's pull key, worked out from
 * their keys as the chain has them (app/lib/pull/chain.ts:
 * readPullKeysState) and from their sign-in passkey (Bench's list,
 * app/lib/passkeys/settings-client.ts). Pure, so the page only draws it.
 *
 * The pull key is the member's sign-in passkey, registered on-chain as it
 * is (client.ts: `existing`): the page tells which it is by its public key.
 * One key per owner since 2026-11-28. A key the chain holds that is none of
 * the member's (one from before, or one a replacement put there that the
 * member didn't start) is shown apart; only a replacement changes it.
 */
import { usablePullKeys, type PullKeysState } from "../pull/client";
import { replacementOf, type ExistingPasskey } from "./client";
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
};

export type PasskeysPanel =
  /** None is set up: the first one can be. */
  | { kind: "none" }
  | {
      kind: "set_up";
      rows: PasskeyRow[];
      /** A replacement that waits, and when it takes effect (Unix seconds). */
      replacement: { takesEffectAt: number } | null;
      /**
       * A replacement's 7 days have passed: the passkey shown is the
       * replacement and the only one, since when (Unix seconds). The chain
       * still lists the old ones until the keys are next used.
       */
      replacedAt: number | null;
    };

/** A key's mark: its first eight and last six hex characters. */
export function passkeyMark(key: Uint8Array): string {
  const hex = bytesToHex(key);
  return `${hex.slice(0, 8)}…${hex.slice(-6)}`;
}

export function passkeysPanel(
  state: PullKeysState | null,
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
    })),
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
      /**
       * The keys a pull takes now, in the chain's order, each with the
       * sign-in passkey it is: one, or several in an account from before
       * one key per owner.
       */
      rows: PullKeyRow[];
      /** The sign-in passkeys that aren't the pull key: each can replace it. */
      candidates: SignInPasskey[];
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
  nowMs: number
): PullKeysPart {
  const panel = passkeysPanel(state, nowMs);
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
    candidates,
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
 * The member's sign-in passkeys as client.ts takes them (`knownPasskeys`):
 * the prompt for the pull key's approval then offers the one that is the
 * pull key by name. One whose credential id or key can't be read is left
 * out: the prompt then offers every passkey the device has for Bench.
 */
export function knownPasskeysOf(
  signIn: readonly SignInPasskey[]
): ExistingPasskey[] {
  const known: ExistingPasskey[] = [];
  for (const passkey of signIn) {
    try {
      known.push(existingPasskey(passkey));
    } catch {
      // Not one client.ts can name.
    }
  }
  return known;
}
