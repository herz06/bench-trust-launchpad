/**
 * The pull key follows the passkey (decided 2026-11-28, one passkey per
 * member): when an owner's new sign-in passkey has taken over, their pull
 * key on-chain is still the old passkey, and only a signed-in session can
 * start its replacement (the wallet signs `start_pull_key_recovery`, with
 * Bench's approval, which Bench mails). So the owner is shown it, and starts
 * it in one action, wherever they are when it's known: at the end of the
 * sign-in with the new passkey (sign-in-steps-view.tsx), in Settings
 * (passkeys-panel.tsx) and on My Token. It then takes 7 more days: an owner
 * who lost their passkey pulls again after up to 14 days.
 *
 * Never started without the owner: this only says whether to offer it.
 * Never silently skipped: the offer stands on each of those pages for as
 * long as the pull key isn't the member's passkey and nothing of theirs
 * waits to make it so. Pure, so each page only draws it.
 */
import type { PullKeysState } from "../pull/client";
import { pullKeysPart, type SignInPasskey } from "../pull-keys/panel";

export type PullKeyFollowUp =
  /**
   * Nothing to start: the owner has no pull key yet (the close registers
   * their passkey as the first), the pull key is their passkey, or the
   * chain or Bench's answer isn't known yet.
   */
  | { kind: "none" }
  /** A replacement with the member's passkey waits: it approves pulls from then (Unix seconds). */
  | { kind: "waiting"; passkey: SignInPasskey; takesEffectAt: number }
  /**
   * The pull key isn't the member's passkey and nothing of theirs waits to
   * make it so: its replacement can start now, with `passkey`. `foreign`
   * says when a replacement with a key that isn't the member's takes effect
   * (Unix seconds), or null: one the member didn't start, which theirs
   * replaces (starting again restarts the 7 days with their key).
   */
  | { kind: "start"; passkey: SignInPasskey; foreign: number | null };

/**
 * Whether the owner's pull key must follow their passkey: `state` is the
 * wallet's keys on the chain (null without an account, undefined while not
 * read), `passkey` the member's sign-in passkey as Bench lists it (null
 * while not known, or before they have one).
 */
export function pullKeyFollowUp(
  state: PullKeysState | null | undefined,
  passkey: SignInPasskey | null,
  nowMs: number
): PullKeyFollowUp {
  if (state === undefined || passkey === null) return { kind: "none" };
  const part = pullKeysPart(state, [passkey], nowMs);
  if (part.kind === "none" || !part.noneOfYours) return { kind: "none" };
  if (part.replacement?.signIn)
    return {
      kind: "waiting",
      passkey,
      takesEffectAt: part.replacement.takesEffectAt,
    };
  return {
    kind: "start",
    passkey,
    foreign: part.replacement ? part.replacement.takesEffectAt : null,
  };
}

/** What a page says of the follow-up, by its kind; null where there's nothing to say. */
export function pullKeyFollowUpText(
  followUp: PullKeyFollowUp,
  when: (unixSeconds: number) => string
): string | null {
  switch (followUp.kind) {
    case "none":
      return null;
    case "waiting":
      return `Your passkey approves pulls from ${when(followUp.takesEffectAt)}. Until then the passkey before it does, and can stop it.`;
    case "start":
      return followUp.foreign === null
        ? "The passkey that approves your pulls is still your old one, so you can't pull with this one. Make this one approve pulls: it takes 7 days, and Bench mails you that it started."
        : `A replacement of the passkey that approves your pulls, with a passkey that isn't yours, takes effect on ${when(followUp.foreign)}. Replace it with yours now: it takes 7 days from now, and Bench mails you that it started.`;
  }
}
