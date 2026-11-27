/**
 * token-account.ts: an SPL token account, field by field, and what stands
 * on a member's (the second review's H-04), against the Token program's
 * own layout written out here by hand. No network:
 *   bun test --conditions=react-server app/lib/chain/token-account.test.ts
 */
import { describe, expect, test } from "bun:test";
import { getAddressEncoder, type Address } from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  CLEAR_STANDING,
  decodeTokenAccount,
  standingOf,
  standsInTheWay,
} from "./token-account";

const MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const THIRD = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" as Address;

/**
 * The Token program's `Account`, 165 bytes: the mint (0), the owner (32),
 * the amount (64), the delegate as a COption (a u32 tag at 72, the address
 * at 76), the state (108), whether it is native as a COption (a u32 tag at
 * 109, the rent reserve at 113), the delegated amount (121) and the close
 * authority as a COption (a u32 tag at 129, the address at 133).
 */
function account(fields: {
  mint?: Address;
  owner?: Address;
  amount?: bigint;
  delegate?: Address;
  delegatedAmount?: bigint;
  state?: number;
  native?: bigint;
  closeAuthority?: Address;
  size?: number;
}): Uint8Array {
  const data = new Uint8Array(fields.size ?? 165);
  const key = getAddressEncoder();
  const view = new DataView(data.buffer);
  data.set(key.encode(fields.mint ?? MINT), 0);
  data.set(key.encode(fields.owner ?? WALLET), 32);
  view.setBigUint64(64, fields.amount ?? 0n, true);
  if (fields.delegate) {
    view.setUint32(72, 1, true);
    data.set(key.encode(fields.delegate), 76);
  }
  data[108] = fields.state ?? 1;
  if (fields.native !== undefined) {
    view.setUint32(109, 1, true);
    view.setBigUint64(113, fields.native, true);
  }
  view.setBigUint64(121, fields.delegatedAmount ?? 0n, true);
  if (fields.closeAuthority) {
    view.setUint32(129, 1, true);
    data.set(key.encode(fields.closeAuthority), 133);
  }
  return data;
}

describe("a token account, field by field", () => {
  test("every field from its place", () => {
    expect(
      decodeTokenAccount(
        account({
          amount: (1n << 64n) - 1n,
          delegate: OTHER,
          delegatedAmount: 77n,
          native: 2_039_280n,
          closeAuthority: THIRD,
        })
      )
    ).toEqual({
      mint: MINT,
      owner: WALLET,
      amount: (1n << 64n) - 1n,
      delegate: OTHER,
      delegatedAmount: 77n,
      state: 1,
      isNative: true,
      closeAuthority: THIRD,
    });
    // Neither permission: both none.
    expect(decodeTokenAccount(account({ amount: 5n }))).toMatchObject({
      delegate: null,
      closeAuthority: null,
      isNative: false,
    });
    // A frozen one is still read: whether it can be used is the caller's.
    expect(decodeTokenAccount(account({ state: 2 }))?.state).toBe(2);
  });

  test("no account: another size, never initialized, or an option tag the Token program wouldn't read", () => {
    expect(decodeTokenAccount(account({ size: 164 }))).toBeNull();
    expect(decodeTokenAccount(account({ size: 170 }))).toBeNull();
    expect(decodeTokenAccount(account({ state: 0 }))).toBeNull();
    expect(decodeTokenAccount(account({ state: 3 }))).toBeNull();
    for (const at of [72, 109, 129]) {
      const bad = account({});
      bad[at] = 2;
      expect(decodeTokenAccount(bad)).toBeNull();
      const high = account({});
      high[at + 3] = 1;
      expect(decodeTokenAccount(high)).toBeNull();
    }
  });
});

describe("what stands on a member's account", () => {
  const expected = {
    mint: MINT,
    wallet: WALLET,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  };
  const at = (data: Uint8Array, owner: Address = TOKEN_PROGRAM_ADDRESS) => ({
    owner,
    data,
  });

  test("a delegate, a close authority, both, or an account another wallet holds", () => {
    expect(standingOf(at(account({ delegate: OTHER })), expected)).toEqual({
      delegate: OTHER,
      closeAuthority: null,
      handedAway: false,
    });
    expect(
      standingOf(at(account({ closeAuthority: OTHER })), expected)
    ).toEqual({ delegate: null, closeAuthority: OTHER, handedAway: false });
    expect(
      standingOf(
        at(account({ delegate: OTHER, closeAuthority: THIRD })),
        expected
      )
    ).toEqual({ delegate: OTHER, closeAuthority: THIRD, handedAway: false });
    // Another wallet holds it: whatever else is on it isn't the member's to see to.
    expect(
      standingOf(
        at(account({ owner: OTHER, delegate: OTHER, closeAuthority: OTHER })),
        expected
      )
    ).toEqual({ delegate: null, closeAuthority: null, handedAway: true });
    for (const standing of [
      { ...CLEAR_STANDING, delegate: OTHER },
      { ...CLEAR_STANDING, closeAuthority: OTHER },
      { ...CLEAR_STANDING, handedAway: true },
    ])
      expect(standsInTheWay(standing)).toBe(true);
  });

  test("nothing stands: no account, a clean one, or one that isn't a token account of the mint at all", () => {
    for (const read of [
      null,
      at(account({})),
      at(account({ mint: OTHER, delegate: OTHER })),
      at(account({ delegate: OTHER }), TOKEN_2022),
      at(account({ state: 0, owner: OTHER })),
    ])
      expect(standingOf(read, expected)).toEqual(CLEAR_STANDING);
    expect(standsInTheWay(CLEAR_STANDING)).toBe(false);
  });
});
