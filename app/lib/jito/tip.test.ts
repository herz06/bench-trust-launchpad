import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  getAddressDecoder,
  getAddressEncoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  DEFAULT_TIP_LAMPORTS,
  getTipInstruction,
  JITO_DONT_FRONT_ADDRESS,
  JITO_TIP_ACCOUNTS,
  MAX_TIP_LAMPORTS,
  MIN_TIP_LAMPORTS,
  parseTipInstruction,
  pickTipAccount,
} from "./tip";

/** A distinct, valid address from a seed byte (a stand-in that never signs). */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const hex = (bytes: ArrayLike<number>) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const payer = addressOf(1);
const tipAccount = JITO_TIP_ACCOUNTS[3];

const tip = (lamports: bigint = DEFAULT_TIP_LAMPORTS) =>
  getTipInstruction({ payer, tipAccount, lamports });

describe("Jito's accounts", () => {
  test("eight distinct tip accounts, each a 32-byte address", () => {
    expect(JITO_TIP_ACCOUNTS).toHaveLength(8);
    expect(new Set(JITO_TIP_ACCOUNTS).size).toBe(8);
    for (const account of JITO_TIP_ACCOUNTS)
      expect(getAddressEncoder().encode(account)).toHaveLength(32);
  });

  test("the marker is an address that starts with jitodontfront", () => {
    expect(JITO_DONT_FRONT_ADDRESS.startsWith("jitodontfront")).toBe(true);
    expect(getAddressEncoder().encode(JITO_DONT_FRONT_ADDRESS)).toHaveLength(
      32
    );
  });

  test("a tip account is picked over the whole list", () => {
    expect(pickTipAccount(() => 0)).toBe(JITO_TIP_ACCOUNTS[0]);
    expect(pickTipAccount(() => 0.5)).toBe(JITO_TIP_ACCOUNTS[4]);
    expect(pickTipAccount(() => 0.999999)).toBe(JITO_TIP_ACCOUNTS[7]);
    // A generator that returns 1 (it shouldn't) still picks an account.
    expect(pickTipAccount(() => 1)).toBe(JITO_TIP_ACCOUNTS[7]);
  });
});

describe("the tip", () => {
  test("a System Program transfer from the payer, naming the marker read-only", () => {
    const instruction = tip(100_000n);
    expect(instruction.programAddress).toBe(
      "11111111111111111111111111111111" as Address
    );
    expect(instruction.accounts).toEqual([
      { address: payer, role: AccountRole.WRITABLE_SIGNER },
      { address: tipAccount, role: AccountRole.WRITABLE },
      { address: JITO_DONT_FRONT_ADDRESS, role: AccountRole.READONLY },
    ]);
    // Transfer is the System Program's instruction 2 (a u32), then the
    // lamports (a u64), little-endian: what @solana-program/system 0.16.0's
    // getTransferSolInstruction and web3.js 1.x's SystemProgram.transfer write.
    expect(hex(instruction.data!)).toBe("02000000a086010000000000");
  });

  test("only to Jito's accounts, and only within the limits", () => {
    expect(() =>
      getTipInstruction({ payer, tipAccount: addressOf(9), lamports: 5_000n })
    ).toThrow("Not one of Jito's tip accounts");
    expect(() => tip(MIN_TIP_LAMPORTS - 1n)).toThrow("A tip is between");
    expect(() => tip(MAX_TIP_LAMPORTS + 1n)).toThrow("A tip is between");
    expect(() => tip(MIN_TIP_LAMPORTS)).not.toThrow();
    expect(() => tip(MAX_TIP_LAMPORTS)).not.toThrow();
  });

  test("is read back as it was built", () => {
    for (const lamports of [
      MIN_TIP_LAMPORTS,
      DEFAULT_TIP_LAMPORTS,
      MAX_TIP_LAMPORTS,
    ]) {
      expect(parseTipInstruction(tip(lamports))).toEqual({
        payer,
        tipAccount,
        lamports,
      });
    }
  });
});

describe("what isn't a tip", () => {
  const good = tip();
  const withAccounts = (
    change: (accounts: NonNullable<Instruction["accounts"]>[number][]) => void
  ): Instruction => {
    const accounts = [...good.accounts!];
    change(accounts);
    return { ...good, accounts };
  };
  const withData = (data: Uint8Array): Instruction => ({ ...good, data });
  const dataOf = (kind: number, lamports: bigint, length = 12) => {
    const data = new Uint8Array(length);
    const view = new DataView(data.buffer);
    view.setUint32(0, kind, true);
    view.setBigUint64(4, lamports, true);
    return data;
  };

  test("another program's instruction", () => {
    expect(
      parseTipInstruction({ ...good, programAddress: addressOf(7) })
    ).toBeNull();
  });

  test("a transfer to anyone but Jito", () => {
    expect(
      parseTipInstruction(
        withAccounts((accounts) => {
          accounts[1] = { address: addressOf(9), role: AccountRole.WRITABLE };
        })
      )
    ).toBeNull();
  });

  test("a transfer without the marker, with another third account, or with a fourth", () => {
    expect(
      parseTipInstruction(withAccounts((accounts) => accounts.pop()))
    ).toBeNull();
    expect(
      parseTipInstruction(
        withAccounts((accounts) => {
          accounts[2] = { address: addressOf(9), role: AccountRole.READONLY };
        })
      )
    ).toBeNull();
    expect(
      parseTipInstruction(
        withAccounts((accounts) => {
          accounts.push({ address: addressOf(9), role: AccountRole.READONLY });
        })
      )
    ).toBeNull();
  });

  test("accounts with other roles than a tip's", () => {
    expect(
      parseTipInstruction(
        withAccounts((accounts) => {
          accounts[0] = { ...accounts[0], role: AccountRole.WRITABLE };
        })
      )
    ).toBeNull();
    expect(
      parseTipInstruction(
        withAccounts((accounts) => {
          accounts[1] = { ...accounts[1], role: AccountRole.READONLY };
        })
      )
    ).toBeNull();
    // A writable marker: Jito asks for read-only, and nothing may write there.
    expect(
      parseTipInstruction(
        withAccounts((accounts) => {
          accounts[2] = { ...accounts[2], role: AccountRole.WRITABLE };
        })
      )
    ).toBeNull();
  });

  test("another System Program instruction, or a transfer outside the limits", () => {
    // 0 is CreateAccount, 1 Assign, 3 CreateAccountWithSeed.
    for (const kind of [0, 1, 3])
      expect(
        parseTipInstruction(withData(dataOf(kind, DEFAULT_TIP_LAMPORTS)))
      ).toBeNull();
    expect(
      parseTipInstruction(withData(dataOf(2, MIN_TIP_LAMPORTS - 1n)))
    ).toBeNull();
    expect(
      parseTipInstruction(withData(dataOf(2, MAX_TIP_LAMPORTS + 1n)))
    ).toBeNull();
    expect(parseTipInstruction(withData(dataOf(2, 0n)))).toBeNull();
  });

  test("data that is a byte short or a byte long", () => {
    expect(
      parseTipInstruction(withData(dataOf(2, DEFAULT_TIP_LAMPORTS, 13)))
    ).toBeNull();
    expect(
      parseTipInstruction(withData(good.data!.slice(0, 11) as Uint8Array))
    ).toBeNull();
    expect(parseTipInstruction({ ...good, data: undefined })).toBeNull();
  });
});

describe("the tip account, whatever the random number", () => {
  test("always one of Jito's accounts", () => {
    for (const value of [0, 0.5, 0.999999, 1, 1.5, -0.1, -5, NaN, Infinity])
      expect(JITO_TIP_ACCOUNTS).toContain(pickTipAccount(() => value));
  });
});
