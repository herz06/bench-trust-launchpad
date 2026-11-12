import { describe, expect, test } from "bun:test";
import type { PullKeysState } from "../pull/client";
import type { RememberedPasskey } from "./client";
import { bytesToHex, RECOVERY_DELAY } from "./encoding";
import { passkeyMark, passkeysPanel, removalWarning } from "./panel";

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

  test("removing the only passkey this browser made warns that the device may hold none of the others", () => {
    const set = (remembered: RememberedPasskey[]) => {
      const panel = passkeysPanel(state([key(2), key(3)]), remembered, NOW);
      if (panel.kind !== "set_up") throw new Error("not set up");
      return panel;
    };
    const one = set(note(key(3)));
    expect(removalWarning(one, one.rows[1])).toBe(
      "This is the only passkey this browser made. If you can't use any of your other passkeys, you can't pull until a replacement takes effect, 7 days after you start one."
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
