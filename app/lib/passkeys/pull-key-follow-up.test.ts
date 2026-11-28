import { describe, expect, test } from "bun:test";
import type { PullKeysState } from "../pull/client";
import { RECOVERY_DELAY } from "../pull-keys/encoding";
import type { SignInPasskey } from "../pull-keys/panel";
import { pullKeyFollowUp, pullKeyFollowUpText } from "./pull-key-follow-up";

/**
 * When an owner's pull key must follow their passkey (one passkey per
 * member, 2026-11-28): offered at the end of the sign-in with a new
 * passkey, in Settings and on My Token, never started here.
 */

const keyOf = (fill: number) => Uint8Array.from({ length: 33 }, () => fill);
const hex = (fill: number) => Buffer.from(keyOf(fill)).toString("hex");
const NOW = 1_795_900_000_000;
const NOW_S = Math.floor(NOW / 1000);

const state = (
  keys: Uint8Array[],
  more: Partial<PullKeysState> = {}
): PullKeysState => ({
  keys,
  counter: 4n,
  recoveryKey: new Uint8Array(33),
  recoveryStartedAt: 0n,
  ...more,
});

/** The member's sign-in passkey as Settings lists it, with key `fill`. */
const passkey = (fill: number): SignInPasskey => ({
  id: `id-${fill}`,
  credentialId: `cred-${fill}`,
  publicKey: hex(fill),
  label: "Your passkey",
  here: true,
});

const when = (seconds: number) => `at(${seconds})`;

describe("the pull key following the passkey", () => {
  test("nothing while the chain or the passkey isn't known yet", () => {
    expect(pullKeyFollowUp(undefined, passkey(2), NOW)).toEqual({
      kind: "none",
    });
    expect(pullKeyFollowUp(state([keyOf(1)]), null, NOW)).toEqual({
      kind: "none",
    });
  });

  test("nothing for an owner without a pull key: the close sets their passkey up as the first", () => {
    expect(pullKeyFollowUp(null, passkey(2), NOW)).toEqual({ kind: "none" });
    expect(pullKeyFollowUp(state([]), passkey(2), NOW)).toEqual({
      kind: "none",
    });
  });

  test("nothing where the pull key is the passkey, alone or beside a key from before", () => {
    expect(pullKeyFollowUp(state([keyOf(2)]), passkey(2), NOW)).toEqual({
      kind: "none",
    });
    expect(
      pullKeyFollowUp(state([keyOf(1), keyOf(2)]), passkey(2), NOW)
    ).toEqual({ kind: "none" });
  });

  test("the pull key is the old passkey: its replacement is offered with the new one", () => {
    const followUp = pullKeyFollowUp(state([keyOf(1)]), passkey(2), NOW);
    expect(followUp).toEqual({
      kind: "start",
      passkey: passkey(2),
      foreign: null,
    });
    expect(pullKeyFollowUpText(followUp, when)).toBe(
      "The passkey that approves your pulls is still your old one, so you can't pull with this one. Make this one approve pulls: it takes 7 days, and Bench mails you that it started."
    );
  });

  test("its replacement with the passkey already waits: nothing to start, and when it takes effect", () => {
    const started = BigInt(NOW_S - 3_600);
    const followUp = pullKeyFollowUp(
      state([keyOf(1)], { recoveryKey: keyOf(2), recoveryStartedAt: started }),
      passkey(2),
      NOW
    );
    expect(followUp).toEqual({
      kind: "waiting",
      passkey: passkey(2),
      takesEffectAt: Number(started) + RECOVERY_DELAY,
    });
    expect(pullKeyFollowUpText(followUp, when)).toBe(
      `Your passkey approves pulls from at(${Number(started) + RECOVERY_DELAY}). Until then the passkey before it does, and can stop it.`
    );
  });

  test("a replacement with a key that isn't the member's waits: theirs is offered, and the other one named", () => {
    const started = BigInt(NOW_S - 3_600);
    const followUp = pullKeyFollowUp(
      state([keyOf(1)], { recoveryKey: keyOf(9), recoveryStartedAt: started }),
      passkey(2),
      NOW
    );
    expect(followUp).toEqual({
      kind: "start",
      passkey: passkey(2),
      foreign: Number(started) + RECOVERY_DELAY,
    });
    expect(pullKeyFollowUpText(followUp, when)).toContain(
      "with a passkey that isn't yours, takes effect on at("
    );
  });

  test("once the replacement's 7 days are over, the pull key is the passkey: nothing more", () => {
    const started = BigInt(NOW_S - RECOVERY_DELAY - 60);
    expect(
      pullKeyFollowUp(
        state([keyOf(1)], {
          recoveryKey: keyOf(2),
          recoveryStartedAt: started,
        }),
        passkey(2),
        NOW
      )
    ).toEqual({ kind: "none" });
    expect(pullKeyFollowUpText({ kind: "none" }, when)).toBeNull();
  });
});
