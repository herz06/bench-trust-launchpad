/**
 * The DLMM Pro pull (pull.ts) and fee claims (claim.ts) as Bench's code
 * builds them, held account by account and role by role to the lists
 * written out by hand from the program's account structs
 * (test-instructions.ts), for every token of the real program's recorded
 * run. No network:
 *   bun test --conditions=react-server app/lib/dlmm/pull.test.ts
 */
import { describe, expect, test } from "bun:test";
import { AccountRole, address, type Instruction } from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  getDlmmWithdrawAllInstructionDataDecoder,
} from "../../generated/bench";
import { dlmmPoolAccountsOf } from "./bench-addresses";
import {
  buildDlmmClaimFeesInstruction,
  buildDlmmCollectFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
} from "./claim";
import {
  buildDlmmWithdrawAllInstruction,
  DLMM_PULL_COMPUTE_UNIT_LIMIT,
} from "./pull";
import {
  CLAIM_ACCOUNTS,
  COLLECT_ACCOUNTS,
  expectedAccounts,
  PULL_ACCOUNTS,
  type Role,
} from "./test-instructions";

const PROGRAM = address(vectors.benchProgram);
const PAYER = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const APPROVAL = {
  expiresAt: 1_790_000_000n,
  clientData: { __kind: "Standard" as const },
};
const ROLE: Record<Role, AccountRole> = {
  WS: AccountRole.WRITABLE_SIGNER,
  W: AccountRole.WRITABLE,
  R: AccountRole.READONLY,
};

/** Every recorded token but the two that only stand for a set of calls. */
const TOKENS = vectors.tokens.filter((token) => token.mint !== undefined);

const poolAccountsOf = (token: (typeof TOKENS)[number]) =>
  dlmmPoolAccountsOf({
    pool: address(token.pool),
    oracle: address(token.oracle),
    reserveX: address(token.reserveX),
    reserveY: address(token.reserveY),
    position: address(token.position),
    positionNftAccount: address(token.positionNftAccount),
    tickArrayLower: address(token.floorTickArray),
    tickArrayUpper: address(token.topTickArray),
  });

/** The instruction's accounts, each as name, address and role, against the hand-written list. */
async function expectAccounts(
  instruction: Instruction,
  list: readonly (readonly [string, Role])[],
  token: (typeof TOKENS)[number]
) {
  const expected = await expectedAccounts(
    token,
    { payer: PAYER, owner: address(token.owner) },
    PROGRAM
  );
  expect(instruction.programAddress).toBe(PROGRAM);
  expect(instruction.accounts?.length).toBe(list.length);
  list.forEach(([name, role], index) => {
    const meta = instruction.accounts![index];
    expect({ index, name, address: meta.address, role: meta.role }).toEqual({
      index,
      name,
      address: expected[name],
      role: ROLE[role],
    });
  });
}

describe("the DLMM Pro pull, as the owner's browser and Bench's relay build it", () => {
  test.each(TOKENS.map((token) => [token.name, token] as const))(
    "%s: 36 accounts in the program's order and roles, and the approval",
    async (_name, token) => {
      const instruction = await buildDlmmWithdrawAllInstruction(
        {
          payer: PAYER,
          owner: address(token.owner),
          mint: address(token.mint),
          accounts: await poolAccountsOf(token),
          approval: APPROVAL,
        },
        PROGRAM
      );
      await expectAccounts(instruction, PULL_ACCOUNTS, token);
      const data = instruction.data!;
      expect(Array.from(data.subarray(0, 8))).toEqual(
        Array.from(DLMM_WITHDRAW_ALL_DISCRIMINATOR)
      );
      expect(getDlmmWithdrawAllInstructionDataDecoder().decode(data)).toEqual({
        discriminator: DLMM_WITHDRAW_ALL_DISCRIMINATOR,
        approval: APPROVAL,
      });
    }
  );

  test("its budget is the one decided: 450,000 compute units", () => {
    expect(DLMM_PULL_COMPUTE_UNIT_LIMIT).toBe(450_000);
  });
});

describe("the DLMM Pro fee claims", () => {
  test.each(TOKENS.map((token) => [token.name, token] as const))(
    "%s: the owner's claim (26 accounts) and Bench's collection (25)",
    async (_name, token) => {
      const input = {
        payer: PAYER,
        owner: address(token.owner),
        mint: address(token.mint),
        accounts: await poolAccountsOf(token),
      };
      const claim = await buildDlmmClaimFeesInstruction(input, PROGRAM);
      await expectAccounts(claim, CLAIM_ACCOUNTS, token);
      expect(Array.from(claim.data!)).toEqual(
        Array.from(DLMM_CLAIM_FEES_DISCRIMINATOR)
      );
      const collect = await buildDlmmCollectFeesInstruction(input, PROGRAM);
      await expectAccounts(collect, COLLECT_ACCOUNTS, token);
      expect(Array.from(collect.data!)).toEqual(
        Array.from(DLMM_COLLECT_FEES_DISCRIMINATOR)
      );
    }
  );

  test("their budgets: 150,000 compute units each", () => {
    expect(DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT).toBe(150_000);
    expect(DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT).toBe(150_000);
  });
});
