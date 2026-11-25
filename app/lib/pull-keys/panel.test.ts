import { describe, expect, test } from "bun:test";
import type { PullKeysState } from "../pull/client";
import type { PasskeyMemory, RememberedPasskey } from "./client";
import { base64url, bytesToHex, RECOVERY_DELAY } from "./encoding";
import {
  existingPasskey,
  passkeyMark,
  passkeysPanel,
  pullKeysPart,
  removalWarning,
  withSignInPasskeys,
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
const note = (...keys: Uint8Array[]): RememberedPasskey[] =>
  keys.map((entry, index) => ({
    credentialId: `credential-${index}`,
    publicKey: bytesToHex(entry),
  }));

describe("what the Settings page shows of the passkeys", () => {
  test("none set up: the first can be", () => {
    expect(passkeysPanel(null, [], NOW)).toEqual({ kind: "none" });
    expect(passkeysPanel(state([]), [], NOW)).toEqual({ kind: "none" });
  });

  test("each passkey in the chain's order, with its mark and whether this browser made it", () => {
    const panel = passkeysPanel(state([key(2), key(3)]), note(key(3)), NOW);
    expect(panel).toEqual({
      kind: "set_up",
      rows: [
        {
          key: key(2),
          label: "Passkey 1",
          mark: "02020202…020202",
          here: false,
        },
        {
          key: key(3),
          label: "Passkey 2",
          mark: "03030303…030303",
          here: true,
        },
      ],
      canAdd: true,
      canRemove: true,
      replacement: null,
      replacedAt: null,
    });
  });

  test("removing the only passkey on this device warns that the device may hold none of the others", () => {
    const set = (remembered: RememberedPasskey[]) => {
      const panel = passkeysPanel(state([key(2), key(3)]), remembered, NOW);
      if (panel.kind !== "set_up") throw new Error("not set up");
      return panel;
    };
    const one = set(note(key(3)));
    expect(removalWarning(one, one.rows[1])).toBe(
      "It is the only one of these passkeys on this device. If you can't use any of the others, you can't pull until a replacement takes effect, 7 days after you start one."
    );
    // Not for a passkey made elsewhere, nor where this browser made two.
    expect(removalWarning(one, one.rows[0])).toBeNull();
    const both = set(note(key(2), key(3)));
    expect(removalWarning(both, both.rows[1])).toBeNull();
    const none = set([]);
    expect(removalWarning(none, none.rows[0])).toBeNull();
  });

  test("the only passkey can't be removed, and a fifth can't be added", () => {
    const one = passkeysPanel(state([key(2)]), [], NOW);
    expect(one).toMatchObject({ canAdd: true, canRemove: false });
    const four = passkeysPanel(
      state([key(2), key(3), key(4), key(5)]),
      [],
      NOW
    );
    expect(four).toMatchObject({ canAdd: false, canRemove: true });
    const three = passkeysPanel(state([key(2), key(3), key(4)]), [], NOW);
    expect(three).toMatchObject({ canAdd: true, canRemove: true });
  });

  test("a replacement that waits: the old passkeys still stand, and it says when it takes effect", () => {
    const started = BigInt(NOW_S - 3_600);
    const panel = passkeysPanel(
      state([key(2), key(3)], {
        recoveryKey: key(9),
        recoveryStartedAt: started,
      }),
      [],
      NOW
    );
    expect(panel).toMatchObject({
      kind: "set_up",
      replacement: { takesEffectAt: Number(started) + RECOVERY_DELAY },
      replacedAt: null,
    });
    expect(panel.kind === "set_up" && panel.rows.map((row) => row.key)).toEqual(
      [key(2), key(3)]
    );
  });

  test("once its 7 days have passed the replacement is the only passkey, whatever the chain still lists", () => {
    const started = BigInt(NOW_S - RECOVERY_DELAY);
    const panel = passkeysPanel(
      state([key(2), key(3)], {
        recoveryKey: key(9),
        recoveryStartedAt: started,
      }),
      note(key(9)),
      NOW
    );
    expect(panel).toEqual({
      kind: "set_up",
      rows: [
        {
          key: key(9),
          label: "Passkey 1",
          mark: "09090909…090909",
          here: true,
        },
      ],
      canAdd: true,
      canRemove: false,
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
        [],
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

describe("the pull keys beside the sign-in passkeys", () => {
  const one = signIn(2, "Passkey 1", true);
  const two = signIn(3, "Passkey 2");

  test("no pull key yet: every sign-in passkey can become the first", () => {
    expect(pullKeysPart(null, [one, two], [], NOW)).toEqual({
      kind: "none",
      candidates: [one, two],
    });
    expect(pullKeysPart(state([]), [], [], NOW)).toEqual({
      kind: "none",
      candidates: [],
    });
  });

  test("a pull key that is a sign-in passkey carries its name and whether it is here; one that isn't is another passkey", () => {
    const part = pullKeysPart(
      state([key(2), key(7)]),
      [one, two],
      note(key(7)),
      NOW
    );
    expect(part).toEqual({
      kind: "set_up",
      rows: [
        {
          key: key(2),
          label: "Passkey 1",
          mark: "02020202…020202",
          here: true,
          signIn: one,
        },
        {
          key: key(7),
          label: "Other passkey",
          mark: "07070707…070707",
          // Made in this browser for pulls alone, before sign-in passkeys.
          here: true,
          signIn: null,
        },
      ],
      canRemove: true,
      candidates: [two],
      canAdd: true,
      noneOfYours: false,
      replacement: null,
      canReplace: true,
      replacedAt: null,
    });
  });

  test("keys match whatever the case of the list's hex", () => {
    const upper = { ...two, publicKey: two.publicKey.toUpperCase() };
    const part = pullKeysPart(state([key(3)]), [upper], [], NOW);
    expect(part.kind === "set_up" && part.rows[0].signIn).toBe(upper);
  });

  test("none of the sign-in passkeys is a pull key: said, and a replacement with one of them is offered", () => {
    const part = pullKeysPart(state([key(7), key(8)]), [one, two], [], NOW);
    expect(part).toMatchObject({
      kind: "set_up",
      noneOfYours: true,
      candidates: [one, two],
      canAdd: true,
      canReplace: true,
    });
    // Every one is a pull key: nothing to add, nothing to replace with.
    const all = pullKeysPart(state([key(2), key(3)]), [one, two], [], NOW);
    expect(all).toMatchObject({
      noneOfYours: false,
      candidates: [],
      canReplace: false,
    });
  });

  test("four pull keys: none more can be added, though a sign-in passkey isn't one", () => {
    const part = pullKeysPart(
      state([key(2), key(7), key(8), key(9)]),
      [one, two],
      [],
      NOW
    );
    expect(part).toMatchObject({ canAdd: false, candidates: [two] });
  });

  test("a waiting replacement with a sign-in passkey is the member's own, and isn't offered again; one with another key is not theirs", () => {
    const started = BigInt(NOW_S - 3_600);
    const own = pullKeysPart(
      state([key(7)], { recoveryKey: key(3), recoveryStartedAt: started }),
      [one, two],
      [],
      NOW
    );
    expect(own).toMatchObject({
      replacement: {
        takesEffectAt: Number(started) + RECOVERY_DELAY,
        signIn: two,
      },
      canReplace: false,
      // The one it puts in place can still be added now, with a pull key's approval.
      candidates: [one, two],
    });
    const foreign = pullKeysPart(
      state([key(2)], { recoveryKey: key(9), recoveryStartedAt: started }),
      [one, two],
      [],
      NOW
    );
    expect(foreign).toMatchObject({
      replacement: { signIn: null },
      canReplace: true,
    });
  });

  test("once a replacement's 7 days have passed, its key is the only pull key", () => {
    const started = BigInt(NOW_S - RECOVERY_DELAY);
    const part = pullKeysPart(
      state([key(7), key(8)], {
        recoveryKey: key(3),
        recoveryStartedAt: started,
      }),
      [one, two],
      [],
      NOW
    );
    expect(part).toMatchObject({
      rows: [{ key: key(3), label: "Passkey 2", signIn: two }],
      canRemove: false,
      candidates: [one],
      replacement: null,
      replacedAt: NOW_S,
    });
  });

  test("the removal warns where a pull key is the only one of them on this device", () => {
    const part = pullKeysPart(state([key(2), key(3)]), [one, two], [], NOW);
    if (part.kind !== "set_up") throw new Error("not set up");
    expect(removalWarning(part, part.rows[0])).toContain(
      "It is the only one of these passkeys on this device."
    );
    expect(removalWarning(part, part.rows[1])).toBeNull();
  });

  test("a sign-in passkey as client.ts registers it: its credential id and its key, as bytes", () => {
    expect(existingPasskey(two)).toEqual({
      credentialId: new Uint8Array(16).fill(3),
      publicKey: key(3),
    });
  });

  test("the browser's note with the sign-in passkeys beside it: each once, and only the note is written", () => {
    const written: unknown[] = [];
    const base: PasskeyMemory = {
      known: (wallet) =>
        wallet === "w"
          ? [{ credentialId: one.credentialId, publicKey: one.publicKey }]
          : [],
      remember: (wallet, passkey) => void written.push([wallet, passkey]),
    };
    const memory = withSignInPasskeys(base, [one, two]);
    expect(memory.known("w")).toEqual([
      { credentialId: one.credentialId, publicKey: one.publicKey },
      { credentialId: two.credentialId, publicKey: two.publicKey },
    ]);
    const made = { credentialId: new Uint8Array(16), publicKey: key(4) };
    memory.remember("w", made);
    expect(written).toEqual([["w", made]]);
    // The base note's own answer is never changed.
    expect(base.known("w")).toHaveLength(1);
  });
});
