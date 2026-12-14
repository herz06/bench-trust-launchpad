/**
 * The DLMM Pro pull (pull.ts) and fee claims (claim.ts) as Bench's code
 * builds them, held account by account and role by role to the lists
 * written out by hand from the program's account structs
 * (test-instructions.ts), for every token of the real program's recorded
 * run; and the transactions they go in (app/lib/amm/pull.ts, fees.ts),
 * decoded back to exactly the shape the relays accept. No network:
 *   bun test --conditions=react-server app/lib/dlmm/pull.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionSize,
  type Address,
  type Blockhash,
  type Instruction,
  type Transaction,
} from "@solana/kit";
import passkeyVectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  getDlmmWithdrawAllInstructionDataDecoder,
  parseDlmmClaimFeesInstruction,
  parseDlmmWithdrawAllInstruction,
} from "../../generated/bench";
import { buildClaimFeesTransactionFor } from "../amm/fees";
import { buildPullTransactionFor } from "../amm/pull";
import {
  hexToBytes,
  SECP256R1_PROGRAM_ADDRESS,
  secp256r1InstructionData,
  type SignedPasskeyApproval,
} from "../pull-keys/encoding";
import { TransactionTooLargeError } from "../pull-keys/transactions";
import {
  DEFAULT_TIP_LAMPORTS,
  JITO_DONT_FRONT_ADDRESS,
  JITO_TIP_ACCOUNTS,
  parseTipInstruction,
} from "../pull/jito";
import { dlmmPoolAccountsOf, type DlmmPoolAccounts } from "./bench-addresses";
import {
  buildDlmmClaimFeesInstruction,
  buildDlmmCollectFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "./claim";
import {
  buildDlmmWithdrawAllInstruction,
  DLMM_PULL_COMPUTE_UNIT_LIMIT,
  DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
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
  token: (typeof TOKENS)[number],
  program: Address = PROGRAM
) {
  const expected = await expectedAccounts(
    token,
    { payer: PAYER, owner: address(token.owner) },
    program
  );
  expect(instruction.programAddress).toBe(program);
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

  test("for another program address, Bench's accounts move with it, and the pool's stay", async () => {
    const token = TOKENS[0];
    const other = address("FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2");
    const input = {
      payer: PAYER,
      owner: address(token.owner),
      mint: address(token.mint),
      accounts: await poolAccountsOf(token),
      approval: APPROVAL,
    };
    const moved = await buildDlmmWithdrawAllInstruction(input, other);
    // Every account where the program's struct has it, Bench's derived
    // under the other program from raw seeds.
    await expectAccounts(moved, PULL_ACCOUNTS, token, other);
    const here = await buildDlmmWithdrawAllInstruction(input, PROGRAM);
    const at = (name: string) =>
      PULL_ACCOUNTS.findIndex(([named]) => named === name);
    for (const name of [
      "global",
      "pullKeys",
      "tokenState",
      "launchRecord",
      "dlmmPool",
      "tokenVault",
      "saleVault",
      "pullWsol",
      "benchFees",
      "eventAuthority",
      // The order's NFT mint is Bench's, so the order's accounts move too.
      "orderNftMint",
      "orderNftAccount",
      "limitOrder",
    ])
      expect(moved.accounts![at(name)].address).not.toBe(
        here.accounts![at(name)].address
      );
    // The pool's own accounts are DLMM Pro's: they stay where they are.
    for (const name of [
      "pool",
      "oracle",
      "reserveX",
      "reserveY",
      "position",
      "positionNftAccount",
      "tickArrayLower",
      "tickArrayUpper",
      "bitmapExtension",
      "poolAuthority",
      "dlmmEventAuthority",
    ])
      expect(moved.accounts![at(name)].address).toBe(
        here.accounts![at(name)].address
      );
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

// ---------------------------------------------------------------- the transactions

/** The token of the record whose pull and claim the transactions below carry. */
const TOKEN = TOKENS.find((token) => token.name === "life")!;
const ACCOUNTS: DlmmPoolAccounts = await poolAccountsOf(TOKEN);
const MINT = address(TOKEN.mint);
const benchPayer = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
/** The owner whose passkey the program's pull-key vectors hold. */
const owner = address(passkeyVectors.owner);
const lifetime = {
  blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
  lastValidBlockHeight: 1000n,
};
const venue = { amm: "dlmm" as const, mint: MINT, pool: ACCOUNTS.pool };
const pullContext = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer,
  owner,
  venue,
  dlmm: ACCOUNTS,
  lifetime,
  tip: null,
};
const tip = {
  tipAccount: JITO_TIP_ACCOUNTS[5],
  lamports: DEFAULT_TIP_LAMPORTS,
};
const expiresAt = BigInt(passkeyVectors.pull.expiresAt);

/** A passkey signature in transaction form (the bytes needn't verify for these structural tests). */
function signed(
  clientData: SignedPasskeyApproval["approval"]["clientData"] = {
    __kind: "Standard",
  }
): SignedPasskeyApproval {
  return {
    signature: {
      publicKey: hexToBytes(passkeyVectors.passkey.publicKeyHex),
      signature: hexToBytes(passkeyVectors.assertion.signatureHex),
      message: hexToBytes(passkeyVectors.assertion.messageHex),
    },
    approval: { expiresAt, clientData },
  };
}

/** A compiled transaction decoded back: its message, its instructions, its size. */
function decodeTransaction(transaction: Transaction) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    throw new Error(`expected a version 1 message, got ${compiled.version}`);
  const message = decompileTransactionMessage(compiled);
  return {
    size: getTransactionSize(transaction),
    transaction,
    compiled,
    message,
    instructions: message.instructions as readonly Instruction[],
  };
}
const decodeWire = (wire: string) =>
  decodeTransaction(
    getTransactionDecoder().decode(getBase64Encoder().encode(wire))
  );

/** Every account an instruction names, by its name in the program's struct. */
const byName = (accounts: Record<string, { address: Address }>) =>
  Object.fromEntries(
    Object.entries(accounts).map(([name, meta]) => [name, meta.address])
  );
/** The hand-written list's accounts for TOKEN, by name, derived from raw seeds. */
async function expectedByName(
  list: readonly (readonly [string, Role])[],
  signers: { payer: Address; owner: Address },
  program: Address = BENCH_PROGRAM_ADDRESS
) {
  const named = await expectedAccounts(TOKEN, signers, program);
  return Object.fromEntries(list.map(([name]) => [name, named[name]]));
}

const pullOf = (decoded: ReturnType<typeof decodeWire>) =>
  parseDlmmWithdrawAllInstruction(
    decoded.instructions[1] as Parameters<
      typeof parseDlmmWithdrawAllInstruction
    >[0]
  );

describe("the DLMM Pro pull's transaction", () => {
  test("a version 1 message paid by the owner's wallet, with DLMM Pro's pull budget, no priority fee and empty signatures", async () => {
    const decoded = decodeWire(
      await buildPullTransactionFor(pullContext, signed())
    );
    expect(decoded.message.config).toEqual({
      computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    expect(DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT).toBe(32 * 1024 * 1024);
    expect(decoded.compiled.staticAccounts[0]).toBe(owner);
    expect(decoded.message.feePayer.address).toBe(owner);
    expect(decoded.compiled.lifetimeToken).toBe(lifetime.blockhash);
    // The owner signs next, in their browser, as the fee payer; bench_payer
    // last, in the relay.
    expect(Object.keys(decoded.transaction.signatures)).toEqual([
      owner,
      benchPayer,
    ]);
    expect(
      Object.values(decoded.transaction.signatures).every(
        (signature) => signature === null
      )
    ).toBe(true);
  });

  test("the passkey check, then dlmm_withdraw_all directly after it, and nothing else", async () => {
    const approval = signed();
    const decoded = decodeWire(
      await buildPullTransactionFor(pullContext, approval)
    );
    expect(decoded.instructions).toHaveLength(2);
    const [check, pull] = decoded.instructions;
    expect(check.programAddress).toBe(SECP256R1_PROGRAM_ADDRESS);
    expect(check.accounts ?? []).toHaveLength(0);
    expect(new Uint8Array(check.data!)).toEqual(
      secp256r1InstructionData(approval.signature)
    );
    expect(pull.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(pullOf(decoded).data.approval).toEqual({
      expiresAt,
      clientData: { __kind: "Standard" },
    });
  });

  test("dlmm_withdraw_all names the owner's token's accounts and the pool's, as the program's account struct lists them", async () => {
    const decoded = decodeWire(
      await buildPullTransactionFor(pullContext, signed())
    );
    expect(byName(pullOf(decoded).accounts)).toEqual(
      await expectedByName(PULL_ACCOUNTS, { payer: benchPayer, owner })
    );
  });

  test("only bench_payer, as dlmm_withdraw_all's payer, and the owner sign; what the pull writes to is writable, the rest read-only", async () => {
    const decoded = decodeWire(
      await buildPullTransactionFor(pullContext, signed())
    );
    const roles = Object.fromEntries(
      Object.entries(pullOf(decoded).accounts).map(([name, meta]) => [
        name,
        meta.role,
      ])
    );
    expect(roles).toEqual(
      Object.fromEntries(
        PULL_ACCOUNTS.map(([name, role]) => [name, ROLE[role]])
      )
    );
    expect(
      PULL_ACCOUNTS.filter(([, role]) => role === "WS").map(([name]) => name)
    ).toEqual(["payer", "owner"]);
  });

  test("with a tip: a transfer from the owner's wallet to Jito, last, after the pull, naming the marker", async () => {
    const decoded = decodeWire(
      await buildPullTransactionFor({ ...pullContext, tip }, signed())
    );
    expect(decoded.instructions).toHaveLength(3);
    expect(decoded.instructions[0].programAddress).toBe(
      SECP256R1_PROGRAM_ADDRESS
    );
    expect(decoded.instructions[1].programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(parseTipInstruction(decoded.instructions[2])).toEqual({
      payer: owner,
      tipAccount: tip.tipAccount,
      lamports: tip.lamports,
    });
    expect(decoded.compiled.staticAccounts).toContain(JITO_DONT_FRONT_ADDRESS);
    // The tip adds no signer.
    expect(Object.keys(decoded.transaction.signatures)).toEqual([
      owner,
      benchPayer,
    ]);
  });

  test("bench_payer is named by dlmm_withdraw_all alone, as its payer", async () => {
    const decoded = decodeWire(
      await buildPullTransactionFor({ ...pullContext, tip }, signed())
    );
    const naming = decoded.instructions
      .map((instruction, index) => ({
        index,
        at: (instruction.accounts ?? []).flatMap((account, slot) =>
          account.address === benchPayer ? [slot] : []
        ),
      }))
      .filter(({ at }) => at.length > 0);
    expect(naming).toEqual([{ index: 1, at: [0] }]);
  });

  test("the same size whatever Chrome adds to the client data", async () => {
    const standard = decodeWire(
      await buildPullTransactionFor({ ...pullContext, tip }, signed())
    );
    const chrome = decodeWire(
      await buildPullTransactionFor(
        { ...pullContext, tip },
        signed({ __kind: "ChromeExtra" })
      )
    );
    expect(chrome.size).toBe(standard.size);
    // Far inside a version 1 transaction's 4,096 bytes, which the program's
    // tests hold the pull to (dlmm_pull.rs): 1,688 bytes with the tip, its
    // 36 accounts named inline.
    expect(standard.size).toBeLessThan(1_700);
  });

  test("client data no format code covers is sent in full, up to the size limit", async () => {
    const raw = (length: number) =>
      signed({ __kind: "Raw", fields: [new Uint8Array(length).fill(0x61)] });
    const fits = decodeWire(
      await buildPullTransactionFor(pullContext, raw(500))
    );
    expect(fits.size).toBeGreaterThan(1_700);
    expect(
      buildPullTransactionFor(pullContext, raw(4_000))
    ).rejects.toBeInstanceOf(TransactionTooLargeError);
  });

  test("refuses to build for another program than the one this client was generated for", async () => {
    expect(
      buildPullTransactionFor(
        {
          ...pullContext,
          programId: address("11111111111111111111111111111111"),
        },
        signed()
      )
    ).rejects.toThrow("this client was generated for");
  });

  test("a tip outside Jito's accounts or the limits isn't built", async () => {
    expect(
      buildPullTransactionFor(
        { ...pullContext, tip: { tipAccount: owner, lamports: 5_000n } },
        signed()
      )
    ).rejects.toThrow("Not one of Jito's tip accounts");
    expect(
      buildPullTransactionFor(
        { ...pullContext, tip: { ...tip, lamports: 10n ** 9n } },
        signed()
      )
    ).rejects.toThrow("A tip is between");
  });
});

describe("dlmm_withdraw_all as the relay rebuilds it", () => {
  test("the same instruction for the same owner, token, pool's accounts and approval", async () => {
    const approval = signed();
    const decoded = decodeWire(
      await buildPullTransactionFor(pullContext, approval)
    );
    const rebuilt = await buildDlmmWithdrawAllInstruction({
      payer: benchPayer,
      owner,
      mint: MINT,
      accounts: ACCOUNTS,
      approval: approval.approval,
    });
    const sent = decoded.instructions[1];
    expect(sent.programAddress).toBe(rebuilt.programAddress);
    expect(new Uint8Array(sent.data!)).toEqual(new Uint8Array(rebuilt.data!));
    expect(
      (sent.accounts ?? []).map(({ address, role }) => ({ address, role }))
    ).toEqual(
      (rebuilt.accounts ?? []).map(({ address, role }) => ({ address, role }))
    );
  });
});

const claimInput = { benchPayer, owner, venue, dlmm: ACCOUNTS, lifetime };
/** The claim's one instruction, with its accounts by name. */
const claimOf = (decoded: ReturnType<typeof decodeTransaction>) =>
  parseDlmmClaimFeesInstruction(
    decoded.instructions[0] as Parameters<
      typeof parseDlmmClaimFeesInstruction
    >[0]
  );

describe("the DLMM Pro claim's transaction", () => {
  test("a version 1 message paid by bench_payer, with the claim's fixed budget, no priority fee and empty signatures", async () => {
    const decoded = decodeTransaction(
      await buildClaimFeesTransactionFor(claimInput)
    );
    expect(decoded.message.config).toEqual({
      computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });
    expect(DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT).toBe(32 * 1024 * 1024);
    expect(decoded.compiled.staticAccounts[0]).toBe(benchPayer);
    expect(decoded.message.feePayer.address).toBe(benchPayer);
    expect(decoded.compiled.lifetimeToken).toBe(lifetime.blockhash);
    // The owner signs next, in their browser; bench_payer last, in the relay.
    expect(Object.keys(decoded.transaction.signatures)).toEqual([
      benchPayer,
      owner,
    ]);
    expect(
      Object.values(decoded.transaction.signatures).every(
        (signature) => signature === null
      )
    ).toBe(true);
  });

  test("dlmm_claim_fees, and nothing else", async () => {
    const decoded = decodeTransaction(
      await buildClaimFeesTransactionFor(claimInput)
    );
    expect(decoded.instructions).toHaveLength(1);
    const [claim] = decoded.instructions;
    expect(claim.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    // No arguments: the instruction's data is its discriminator.
    expect(new Uint8Array(claim.data!)).toEqual(
      new Uint8Array(DLMM_CLAIM_FEES_DISCRIMINATOR)
    );
    expect(claim.accounts).toHaveLength(26);
    // Nothing named that the instruction doesn't use: its 26 accounts, the
    // program itself among them (its last).
    expect(decoded.compiled.staticAccounts).toHaveLength(26);
    expect(new Set(decoded.compiled.staticAccounts)).toEqual(
      new Set(claim.accounts!.map((account) => account.address))
    );
  });

  test("dlmm_claim_fees names the owner's token's accounts and the pool's, as the program's account struct lists them", async () => {
    const parsed = claimOf(
      decodeTransaction(await buildClaimFeesTransactionFor(claimInput))
    );
    expect(byName(parsed.accounts)).toEqual(
      await expectedByName(CLAIM_ACCOUNTS, { payer: benchPayer, owner })
    );
  });

  test("only bench_payer and the owner sign; what the claim writes to is writable, the rest read-only, the pool writable", async () => {
    const parsed = claimOf(
      decodeTransaction(await buildClaimFeesTransactionFor(claimInput))
    );
    const roles = Object.fromEntries(
      Object.entries(parsed.accounts).map(([name, meta]) => [name, meta.role])
    );
    expect(roles).toEqual(
      Object.fromEntries(
        CLAIM_ACCOUNTS.map(([name, role]) => [name, ROLE[role]])
      )
    );
    expect(
      CLAIM_ACCOUNTS.filter(([, role]) => role === "WS").map(([name]) => name)
    ).toEqual(["payer", "owner"]);
    // DLMM Pro's claim refreshes the pool before it pays, which writes the
    // pool (claim.ts): writable, though a claim moves no price. The program
    // checks that its price and liquidity didn't move.
    expect(roles.pool).toBe(AccountRole.WRITABLE);
  });

  test("1,048 bytes, as the program's tests measured it", async () => {
    // dlmm_fees.rs: the_claims_fit_one_transaction_with_room_to_spare
    // printed "the claim 1048 (26 accounts)".
    expect(
      getTransactionSize(await buildClaimFeesTransactionFor(claimInput))
    ).toBe(1_048);
  });

  test("the same bytes for the same owner, token, pool's accounts and blockhash, whatever the blockhash's last valid height", async () => {
    const built = await buildClaimFeesTransactionFor(claimInput);
    const again = await buildClaimFeesTransactionFor({
      ...claimInput,
      // Not part of the message: the relay rebuilds without knowing it.
      lifetime: { ...lifetime, lastValidBlockHeight: 0n },
    });
    expect(new Uint8Array(again.messageBytes)).toEqual(
      new Uint8Array(built.messageBytes)
    );
  });

  test("another blockhash changes the lifetime field and nothing else", async () => {
    const one = decodeTransaction(
      await buildClaimFeesTransactionFor(claimInput)
    );
    const blockhash =
      "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" as Blockhash;
    const other = decodeTransaction(
      await buildClaimFeesTransactionFor({
        ...claimInput,
        lifetime: { blockhash, lastValidBlockHeight: 1000n },
      })
    );
    expect(other.compiled.lifetimeToken).toBe(blockhash);
    expect({ ...other.compiled, lifetimeToken: "" }).toEqual({
      ...one.compiled,
      lifetimeToken: "",
    });
  });

  test("for another program address, Bench's accounts move with it, and the pool's stay", async () => {
    const program = address("FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2");
    const decoded = decodeTransaction(
      await buildClaimFeesTransactionFor(claimInput, program)
    );
    expect(decoded.instructions[0].programAddress).toBe(program);
    const parsed = claimOf(decoded);
    expect(byName(parsed.accounts)).toEqual(
      await expectedByName(
        CLAIM_ACCOUNTS,
        { payer: benchPayer, owner },
        program
      )
    );
    const theirs = await expectedByName(CLAIM_ACCOUNTS, {
      payer: benchPayer,
      owner,
    });
    expect(parsed.accounts.tokenState.address).not.toBe(theirs.tokenState);
    expect(parsed.accounts.saleVault.address).not.toBe(theirs.saleVault);
    expect(parsed.accounts.benchFees.address).not.toBe(theirs.benchFees);
    // DLMM Pro's own accounts stay where they are.
    expect(parsed.accounts.pool.address).toBe(ACCOUNTS.pool);
    expect(parsed.accounts.reserveY.address).toBe(ACCOUNTS.reserveY);
  });
});

describe("dlmm_claim_fees as an instruction", () => {
  test("the transaction carries exactly the instruction built for bench_payer", async () => {
    const decoded = decodeTransaction(
      await buildClaimFeesTransactionFor(claimInput)
    );
    const built = await buildDlmmClaimFeesInstruction({
      payer: benchPayer,
      owner,
      mint: MINT,
      accounts: ACCOUNTS,
    });
    const sent = decoded.instructions[0];
    expect(sent.programAddress).toBe(built.programAddress);
    expect(new Uint8Array(sent.data!)).toEqual(new Uint8Array(built.data!));
    expect(
      (sent.accounts ?? []).map(({ address, role }) => ({ address, role }))
    ).toEqual(
      (built.accounts ?? []).map(({ address, role }) => ({ address, role }))
    );
  });

  test("an owner who pays the fee themselves is the claim's only signer: it needs nothing of Bench's", async () => {
    const claim = await buildDlmmClaimFeesInstruction({
      payer: owner,
      owner,
      mint: MINT,
      accounts: ACCOUNTS,
    });
    expect(claim.accounts![0]).toMatchObject({
      address: owner,
      role: AccountRole.WRITABLE_SIGNER,
    });
    expect(claim.accounts![1]).toMatchObject({
      address: owner,
      role: AccountRole.WRITABLE_SIGNER,
    });
    const decoded = decodeTransaction(
      await buildClaimFeesTransactionFor({ ...claimInput, benchPayer: owner })
    );
    expect(Object.keys(decoded.transaction.signatures)).toEqual([owner]);
    expect(decoded.compiled.staticAccounts).not.toContain(benchPayer);
  });
});
