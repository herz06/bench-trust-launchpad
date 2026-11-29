import { describe, expect, test } from "bun:test";
import type { PullKeysState } from "../pull/client";
import { base64url, bytesToHex, RECOVERY_DELAY } from "./encoding";
import {
  existingPasskey,
  knownPasskeysOf,
  passkeyMark,
  passkeysPanel,
  pullKeysPart,
  type SignInPasskey,
} from "./panel";

const key = (fill: number) => Uint8Array.from({ length: 33 }, () => fill);
const NOW = 1_762_900_000_000;
const NOW_S = Math.floor(NOW / 1000);
const state = (
  keys: Uint8Array[],
  more: Partial<PullKeysState> = {}
): PullKeysState => ({
  keys,
  counter: 3n,
  recoveryKey: new Uint8Array(33),
  recoveryStartedAt: 0n,
  ...more,
});

describe("what the Settings page shows of the pull key", () => {
  test("none set up: the first can be", () => {
    expect(passkeysPanel(null, NOW)).toEqual({ kind: "none" });
    expect(passkeysPanel(state([]), NOW)).toEqual({ kind: "none" });
  });

  test("the key with its mark; an account from before one key per owner shows each of its keys, in the chain's order", () => {
    expect(passkeysPanel(state([key(2)]), NOW)).toEqual({
      kind: "set_up",
      rows: [{ key: key(2), label: "Passkey 1", mark: "02020202…020202" }],
      replacement: null,
      replacedAt: null,
    });
    const panel = passkeysPanel(state([key(2), key(3)]), NOW);
    expect(
      panel.kind === "set_up" && panel.rows.map((row) => row.label)
    ).toEqual(["Passkey 1", "Passkey 2"]);
  });

  test("a replacement that waits: the old key still stands, and it says when it takes effect", () => {
    const started = BigInt(NOW_S - 3_600);
    const panel = passkeysPanel(
      state([key(2)], { recoveryKey: key(9), recoveryStartedAt: started }),
      NOW
    );
    expect(panel).toMatchObject({
      kind: "set_up",
      replacement: { takesEffectAt: Number(started) + RECOVERY_DELAY },
      replacedAt: null,
    });
    expect(panel.kind === "set_up" && panel.rows.map((row) => row.key)).toEqual(
      [key(2)]
    );
  });

  test("once its 7 days have passed the replacement is the only key, whatever the chain still lists", () => {
    const started = BigInt(NOW_S - RECOVERY_DELAY);
    expect(
      passkeysPanel(
        state([key(2), key(3)], {
          recoveryKey: key(9),
          recoveryStartedAt: started,
        }),
        NOW
      )
    ).toEqual({
      kind: "set_up",
      rows: [{ key: key(9), label: "Passkey 1", mark: "09090909…090909" }],
      replacement: null,
      replacedAt: NOW_S,
    });
    // A second before that it still waits.
    expect(
      passkeysPanel(
        state([key(2)], {
          recoveryKey: key(9),
          recoveryStartedAt: started + 1n,
        }),
        NOW
      )
    ).toMatchObject({ replacement: { takesEffectAt: NOW_S + 1 } });
  });

  test("a key's mark is its first eight and last six hex characters", () => {
    const bytes = Uint8Array.from({ length: 33 }, (_, index) => index);
    expect(passkeyMark(bytes)).toBe("00010203…1e1f20");
  });
});

/** A sign-in passkey of the member's whose key is `key(fill)`. */
const signIn = (fill: number, label: string, here = false): SignInPasskey => ({
  id: `passkey-${fill}`,
  credentialId: base64url(new Uint8Array(16).fill(fill)),
  publicKey: bytesToHex(key(fill)),
  label,
  here,
});

describe("the pull key beside the sign-in passkey", () => {
  const one = signIn(2, "Passkey 1", true);
  const two = signIn(3, "Passkey 2");

  test("no pull key yet: the sign-in passkey can become the first", () => {
    expect(pullKeysPart(null, [one], NOW)).toEqual({
      kind: "none",
      candidates: [one],
    });
    expect(pullKeysPart(state([]), [], NOW)).toEqual({
      kind: "none",
      candidates: [],
    });
  });

  test("a pull key that is the sign-in passkey carries its name; one that isn't is another passkey", () => {
    expect(pullKeysPart(state([key(2), key(7)]), [one, two], NOW)).toEqual({
      kind: "set_up",
      rows: [
        {
          key: key(2),
          label: "Passkey 1",
          mark: "02020202…020202",
          signIn: one,
        },
        {
          key: key(7),
          label: "Other passkey",
          mark: "07070707…070707",
          signIn: null,
        },
      ],
      candidates: [two],
      noneOfYours: false,
      replacement: null,
      canReplace: true,
      replacedAt: null,
    });
  });

  test("keys match whatever the case of the list's hex", () => {
    const upper = { ...two, publicKey: two.publicKey.toUpperCase() };
    const part = pullKeysPart(state([key(3)]), [upper], NOW);
    expect(part.kind === "set_up" && part.rows[0].signIn).toBe(upper);
  });

  test("the sign-in passkey isn't the pull key: said, and a replacement with it is offered", () => {
    expect(pullKeysPart(state([key(7)]), [one], NOW)).toMatchObject({
      kind: "set_up",
      noneOfYours: true,
      candidates: [one],
      canReplace: true,
    });
    // It is the pull key: nothing to replace with.
    expect(pullKeysPart(state([key(2)]), [one], NOW)).toMatchObject({
      noneOfYours: false,
      candidates: [],
      canReplace: false,
    });
  });

  test("a waiting replacement with the sign-in passkey is the member's own, and isn't offered again; one with another key is not theirs", () => {
    const started = BigInt(NOW_S - 3_600);
    expect(
      pullKeysPart(
        state([key(7)], { recoveryKey: key(3), recoveryStartedAt: started }),
        [two],
        NOW
      )
    ).toMatchObject({
      replacement: {
        takesEffectAt: Number(started) + RECOVERY_DELAY,
        signIn: two,
      },
      canReplace: false,
    });
    expect(
      pullKeysPart(
        state([key(2)], { recoveryKey: key(9), recoveryStartedAt: started }),
        [one, two],
        NOW
      )
    ).toMatchObject({ replacement: { signIn: null }, canReplace: true });
  });

  test("once a replacement's 7 days have passed, its key is the only pull key", () => {
    const started = BigInt(NOW_S - RECOVERY_DELAY);
    expect(
      pullKeysPart(
        state([key(7), key(8)], {
          recoveryKey: key(3),
          recoveryStartedAt: started,
        }),
        [one, two],
        NOW
      )
    ).toMatchObject({
      rows: [{ key: key(3), label: "Passkey 2", signIn: two }],
      candidates: [one],
      replacement: null,
      replacedAt: NOW_S,
    });
  });

  test("a sign-in passkey as client.ts registers it: its credential id and its key, as bytes", () => {
    expect(existingPasskey(two)).toEqual({
      credentialId: new Uint8Array(16).fill(3),
      publicKey: key(3),
    });
  });

  test("the sign-in passkeys as the prompt's list: one that can't be read is left out", () => {
    const broken = { ...two, publicKey: "not hex" };
    expect(knownPasskeysOf([one, broken])).toEqual([existingPasskey(one)]);
    expect(knownPasskeysOf([])).toEqual([]);
  });
});
