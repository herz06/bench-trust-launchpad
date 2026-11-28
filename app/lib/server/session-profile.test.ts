/**
 * Bench's session profile: its scope as Turnkey reads it, and the scope's
 * durable-nonce rule as the fake organization applies it
 * (session-profile.ts; the audit's finding S001, 2026-11-26).
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createTransactionMessage,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Instruction,
} from "@solana/kit";
import {
  profileDifferences,
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
  SYSTEM_PROGRAM_ADDRESS,
  sessionScopeRefuses,
} from "./session-profile";

const SYSTEM = address(SYSTEM_PROGRAM_ADDRESS);
const PAYER = address("BenchPayer111111111111111111111111111111111");
const WALLET = address("Wa11et1111111111111111111111111111111111111");
const NONCE = address("Nonce11111111111111111111111111111111111111");
const RECENT_BLOCKHASHES = address(
  "SysvarRecentB1ockHashes11111111111111111111"
);
const MEMO = address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

/** `AdvanceNonceAccount` (tag 4), as a durable-nonce transaction starts. */
function advanceNonce(extra: number[] = []): Instruction {
  return {
    programAddress: SYSTEM,
    accounts: [
      { address: NONCE, role: AccountRole.WRITABLE },
      { address: RECENT_BLOCKHASHES, role: AccountRole.READONLY },
      { address: WALLET, role: AccountRole.READONLY_SIGNER },
    ],
    data: Uint8Array.of(4, 0, 0, 0, ...extra),
  };
}

/** A System Program transfer (tag 2) of 1 SOL out of the wallet. */
const transfer: Instruction = {
  programAddress: SYSTEM,
  accounts: [
    { address: WALLET, role: AccountRole.WRITABLE_SIGNER },
    { address: PAYER, role: AccountRole.WRITABLE },
  ],
  data: Uint8Array.of(2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0),
};

/** A memo with no data at all, to put first. */
const emptyMemo: Instruction = {
  programAddress: MEMO,
  accounts: [{ address: WALLET, role: AccountRole.READONLY_SIGNER }],
  data: new Uint8Array(),
};

function messageOf(instructions: Instruction[]): Uint8Array {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(PAYER, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhash("11111111111111111111111111111111"),
          lastValidBlockHeight: 0n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  return new Uint8Array(compileTransaction(message).messageBytes);
}

describe("Bench's session profile", () => {
  test("its scope: signing alone, and no transaction that starts by advancing a nonce", () => {
    // What Turnkey keeps for good once the profile is made: any change is a
    // new profile. Checked on the test organization, 2026-11-27.
    expect(SESSION_PROFILE_SCOPE).toBe(
      "activity.kind == 'SIGN_TRANSACTION' && solana.tx.instructions[0..1].filter(i, i.program_key == '11111111111111111111111111111111').all(i, i.instruction_data_hex[0..8] != '04000000')"
    );
  });

  test("the rule refuses a transaction whose first instruction advances a nonce, whatever its data goes on with", () => {
    expect(sessionScopeRefuses(messageOf([advanceNonce(), transfer]))).toBe(
      true
    );
    expect(
      sessionScopeRefuses(messageOf([advanceNonce([0xff]), transfer]))
    ).toBe(true);
    // A System Program instruction too short to tell: Turnkey's slice fails.
    const short: Instruction = { ...advanceNonce(), data: Uint8Array.of(4) };
    expect(sessionScopeRefuses(messageOf([short, transfer]))).toBe(true);
  });

  test("and nothing else: the advance later, other System instructions or none, other programs first, however short their data", () => {
    expect(sessionScopeRefuses(messageOf([transfer, advanceNonce()]))).toBe(
      false
    );
    expect(sessionScopeRefuses(messageOf([transfer]))).toBe(false);
    expect(sessionScopeRefuses(messageOf([emptyMemo, transfer]))).toBe(false);
  });
});

describe("the profile an organization holds, against Bench's (--check; the second review's H-12)", () => {
  const benchs = {
    sessionProfileId: "profile-1",
    sessionProfileName: SESSION_PROFILE_NAME,
    scope: SESSION_PROFILE_SCOPE,
    expirationSeconds: String(SESSION_PROFILE_SECONDS),
  };

  test("Bench's profile, by its id among others, passes", () => {
    expect(
      profileDifferences(
        [{ ...benchs, sessionProfileId: "profile-0", scope: "x" }, benchs],
        "profile-1"
      )
    ).toEqual([]);
  });

  test("an id that names no profile, or a weaker one, is said, field by field", () => {
    expect(profileDifferences([benchs], "profile-2")).toEqual([
      "no profile with that id in the organization",
    ]);
    // The first scope, from before durable nonces were refused.
    const older = {
      ...benchs,
      sessionProfileName: "bench-signing",
      scope: "activity.kind == 'SIGN_TRANSACTION'",
      expirationSeconds: "31536000",
    };
    expect(profileDifferences([older], "profile-1")).toEqual([
      `its name is "bench-signing", Bench's "${SESSION_PROFILE_NAME}"`,
      `its scope is "activity.kind == 'SIGN_TRANSACTION'", Bench's ${JSON.stringify(SESSION_PROFILE_SCOPE)}`,
      `its sessions last 31536000 seconds, Bench's ${SESSION_PROFILE_SECONDS}`,
    ]);
    expect(
      profileDifferences(
        [{ ...benchs, expirationSeconds: undefined }],
        "profile-1"
      )
    ).toEqual([
      `its sessions have no limit, Bench's last ${SESSION_PROFILE_SECONDS} seconds`,
    ]);
  });
});
