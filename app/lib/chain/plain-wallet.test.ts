import { describe, expect, test } from "bun:test";
import { address, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { isPlainWallet, type WalletAccount } from "./plain-wallet";

const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
/** A nonce account's size: what the System Program's `InitializeNonceAccount` needs. */
const NONCE_ACCOUNT_SIZE = 80;

/** An account of `owner` holding `lamports` and `size` bytes of data. */
const account = (
  owner: Address,
  size = 0,
  lamports = 1_000_000_000n
): WalletAccount => ({ owner, lamports, data: new Uint8Array(size) });

describe("isPlainWallet", () => {
  test("a System Program account without data is plain, whatever it holds; so is an address nothing lives at", () => {
    for (const lamports of [0n, 1n, 1_000_000_000n])
      expect(isPlainWallet(account(SYSTEM_PROGRAM, 0, lamports))).toBe(true);
    expect(isPlainWallet(null)).toBe(true);
    expect(isPlainWallet(undefined)).toBe(true);
  });

  test("the three ways a wallet's key can change it are each not plain: handed to another program, given data, made a nonce account", () => {
    // `Assign`: another program owns it, without data.
    expect(isPlainWallet(account(BENCH_PROGRAM_ADDRESS))).toBe(false);
    // `Allocate`: still the System Program's, with data.
    for (const size of [1, 10, 165])
      expect(isPlainWallet(account(SYSTEM_PROGRAM, size))).toBe(false);
    // A nonce account: the System Program's, with the nonce's 80 bytes.
    expect(isPlainWallet(account(SYSTEM_PROGRAM, NONCE_ACCOUNT_SIZE))).toBe(
      false
    );
    // Another program's, with data: a token account, say.
    expect(
      isPlainWallet(
        account(address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), 165)
      )
    ).toBe(false);
  });
});
