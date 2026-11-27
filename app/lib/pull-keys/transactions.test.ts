/**
 * The pull-key transactions decode back to exactly the shape the relay accepts:
 * a version 1 message with its budget in the config, fee payer bench_payer,
 * Bench's approval of the key first for register and start recovery, the
 * secp256r1 check(s), one Bench instruction last, the right signers, and
 * empty signatures. No network (a stand-in measures the budget):
 *   bun test app/lib/pull-keys
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  decompileTransactionMessage,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  SolanaError,
  type Blockhash,
  type Instruction,
  type TransactionMessage,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  parseAddPullKeyInstruction,
  parseCancelPullKeyRecoveryInstruction,
  parseRegisterPullKeyInstruction,
  parseRemovePullKeyInstruction,
  parseStartPullKeyRecoveryInstruction,
} from "../../generated/bench";
import {
  ED25519_PROGRAM_ADDRESS,
  hexToBytes,
  SECP256R1_PROGRAM_ADDRESS,
  secp256r1InstructionData,
  type SignedPasskeyApproval,
} from "./encoding";
import {
  buildAddPullKeyTransaction,
  buildCancelPullKeyRecoveryTransaction,
  buildRegisterPullKeyTransaction,
  buildRemovePullKeyTransaction,
  buildStartPullKeyRecoveryTransaction,
  computeUnitBudget,
  loadedDataBudget,
  TransactionSimulationError,
  TransactionTooLargeError,
  type BenchKeyApproval,
  type EstimateResourceLimits,
  type PullKeyTransactionContext,
} from "./transactions";

const INSTRUCTIONS_SYSVAR = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const benchPayer = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
const owner = address(vectors.owner);

/** What the stand-in "measures", and the messages it was asked to measure. */
const MEASURED = {
  computeUnitLimit: 40_000,
  loadedAccountsDataSizeLimit: 300_000,
};
const measuredMessages: TransactionMessage[] = [];
const estimateResourceLimits = (async (message: TransactionMessage) => {
  measuredMessages.push(message);
  return MEASURED;
}) as unknown as EstimateResourceLimits;

const context: PullKeyTransactionContext = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer,
  owner,
  lifetime: {
    blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
    lastValidBlockHeight: 1000n,
  },
  estimateResourceLimits,
};

const newKey = hexToBytes(vectors.passkey.publicKeyHex);
const registeredKey = hexToBytes(vectors.keyChange.add.keyHex);
const expiresAt = BigInt(vectors.pullKeyProof.expiresAt);
/** Bench's approval of the key, as the route answers it: the program's golden Ed25519 instruction. */
const benchApproval: BenchKeyApproval = {
  instructionData: hexToBytes(
    vectors.keyApproval.firstKey.ed25519InstructionDataHex
  ),
};

/** A passkey signature in transaction form (the bytes needn't verify for these structural tests). */
function signed(
  publicKey: Uint8Array,
  kind: "Standard" | "ChromeExtra" = "Standard"
): SignedPasskeyApproval {
  return {
    signature: {
      publicKey,
      signature: hexToBytes(vectors.assertion.signatureHex),
      message: hexToBytes(vectors.assertion.messageHex),
    },
    approval: { expiresAt, clientData: { __kind: kind } },
  };
}

function decode(wire: string) {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    throw new Error(`expected a version 1 message, got ${compiled.version}`);
  const message = decompileTransactionMessage(compiled);
  return {
    transaction,
    compiled,
    message,
    instructions: message.instructions as readonly Instruction[],
  };
}

/**
 * Budget, fee payer, signers, empty signatures, and before the Bench
 * instruction Bench's approval (where given), then the secp256r1 checks.
 */
function expectShape(
  decoded: ReturnType<typeof decode>,
  checks: SignedPasskeyApproval[],
  signers: string[],
  approval?: BenchKeyApproval
) {
  expect(decoded.message.config).toEqual({
    computeUnitLimit: computeUnitBudget(MEASURED.computeUnitLimit),
    loadedAccountsDataSizeLimit: loadedDataBudget(
      MEASURED.loadedAccountsDataSizeLimit
    ),
  });
  expect(decoded.compiled.staticAccounts[0]).toBe(benchPayer);
  expect(decoded.message.feePayer.address).toBe(benchPayer);
  expect(Object.keys(decoded.transaction.signatures)).toEqual(signers);
  expect(
    Object.values(decoded.transaction.signatures).every(
      (signature) => signature === null
    )
  ).toBe(true);
  expect(decoded.compiled.lifetimeToken).toBe(context.lifetime.blockhash);
  const first = approval ? 1 : 0;
  expect(decoded.instructions).toHaveLength(first + checks.length + 1);
  if (approval) {
    const [check] = decoded.instructions;
    expect(check.programAddress).toBe(ED25519_PROGRAM_ADDRESS);
    expect(check.accounts ?? []).toHaveLength(0);
    expect(Uint8Array.from(check.data!)).toEqual(
      Uint8Array.from(approval.instructionData)
    );
  }
  checks.forEach((check, index) => {
    const instruction = decoded.instructions[first + index];
    expect(instruction.programAddress).toBe(SECP256R1_PROGRAM_ADDRESS);
    expect(instruction.accounts ?? []).toHaveLength(0);
    expect(new Uint8Array(instruction.data!)).toEqual(
      secp256r1InstructionData(check.signature)
    );
  });
  const bench = decoded.instructions[first + checks.length];
  expect(bench.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
  return bench as Parameters<typeof parseRegisterPullKeyInstruction>[0];
}

describe("pull-key transactions", () => {
  test("register: Bench's approval of the key, the new key's proof, then register_pull_key signed by bench_payer and the wallet", async () => {
    const proof = signed(newKey);
    const decoded = decode(
      await buildRegisterPullKeyTransaction(context, {
        key: newKey,
        proof,
        benchApproval,
      })
    );
    const parsed = parseRegisterPullKeyInstruction(
      expectShape(decoded, [proof], [benchPayer, owner], benchApproval)
    );
    expect(parsed.accounts.payer.address).toBe(benchPayer);
    expect(parsed.accounts.owner.address).toBe(owner);
    expect(parsed.accounts.global.address).toBe((await findGlobalPda())[0]);
    expect(parsed.accounts.pullKeys.address).toBe(
      (await findPullKeysPda({ owner }))[0]
    );
    expect(parsed.accounts.instructions.address).toBe(INSTRUCTIONS_SYSVAR);
    expect(new Uint8Array(parsed.data.key)).toEqual(newKey);
    expect(parsed.data.proof).toEqual({
      expiresAt,
      clientData: { __kind: "Standard" },
    });
  });

  test("add: the registered key's approval two before, the new key's proof directly before", async () => {
    const approval = signed(registeredKey, "ChromeExtra");
    const proof = signed(newKey);
    const decoded = decode(
      await buildAddPullKeyTransaction(context, { newKey, approval, proof })
    );
    const parsed = parseAddPullKeyInstruction(
      expectShape(decoded, [approval, proof], [benchPayer, owner])
    );
    expect(parsed.accounts.owner.address).toBe(owner);
    expect(parsed.accounts.pullKeys.address).toBe(
      (await findPullKeysPda({ owner }))[0]
    );
    expect(new Uint8Array(parsed.data.newKey)).toEqual(newKey);
    expect(parsed.data.approval.clientData).toEqual({ __kind: "ChromeExtra" });
    expect(parsed.data.proof.clientData).toEqual({ __kind: "Standard" });
  });

  test("remove: one approval, signed by bench_payer and the wallet", async () => {
    const approval = signed(registeredKey);
    const decoded = decode(
      await buildRemovePullKeyTransaction(context, { key: newKey, approval })
    );
    const parsed = parseRemovePullKeyInstruction(
      expectShape(decoded, [approval], [benchPayer, owner])
    );
    expect(parsed.accounts.owner.address).toBe(owner);
    expect(new Uint8Array(parsed.data.key)).toEqual(newKey);
    expect(parsed.data.approval.expiresAt).toBe(expiresAt);
  });

  test("start recovery: Bench's approval of the replacement, its proof, signed by bench_payer and the wallet", async () => {
    const proof = signed(newKey);
    const decoded = decode(
      await buildStartPullKeyRecoveryTransaction(context, {
        newKey,
        proof,
        benchApproval,
      })
    );
    const parsed = parseStartPullKeyRecoveryInstruction(
      expectShape(decoded, [proof], [benchPayer, owner], benchApproval)
    );
    expect(parsed.accounts.owner.address).toBe(owner);
    expect(new Uint8Array(parsed.data.newKey)).toEqual(newKey);
  });

  test("cancel recovery: one approval, and only bench_payer signs", async () => {
    const approval = signed(registeredKey);
    const decoded = decode(
      await buildCancelPullKeyRecoveryTransaction(context, { approval })
    );
    const parsed = parseCancelPullKeyRecoveryInstruction(
      expectShape(decoded, [approval], [benchPayer])
    );
    expect(parsed.accounts.pullKeys.address).toBe(
      (await findPullKeysPda({ owner }))[0]
    );
    expect(parsed.accounts.global.address).toBe((await findGlobalPda())[0]);
    expect(decoded.compiled.staticAccounts).not.toContain(owner);
  });

  test("a relay running another program is refused", async () => {
    const other = {
      ...context,
      programId: address("Secp256r1SigVerify1111111111111111111111111"),
    };
    await expect(
      buildRegisterPullKeyTransaction(other, {
        key: newKey,
        proof: signed(newKey),
        benchApproval,
      })
    ).rejects.toThrow(/generated for/);
  });

  test("an approval too large for one transaction asks for another approval, before simulating", async () => {
    const huge: SignedPasskeyApproval = {
      ...signed(registeredKey),
      approval: {
        expiresAt,
        // v1 allows 4,096 bytes: this alone is over.
        clientData: { __kind: "Raw", fields: [new Uint8Array(4_000)] },
      },
    };
    const before = measuredMessages.length;
    await expect(
      buildAddPullKeyTransaction(context, {
        newKey,
        approval: huge,
        proof: signed(newKey),
      })
    ).rejects.toBeInstanceOf(TransactionTooLargeError);
    expect(measuredMessages.length).toBe(before);
  });
});

describe("the budget", () => {
  test("is measured on the version 1 message with provisory limits, before signing", async () => {
    const before = measuredMessages.length;
    await buildRemovePullKeyTransaction(context, {
      key: newKey,
      approval: signed(registeredKey),
    });
    expect(measuredMessages.length).toBe(before + 1);
    const measured = measuredMessages[before];
    expect(measured.version).toBe(1);
    expect((measured as TransactionMessage & { version: 1 }).config).toEqual({
      computeUnitLimit: 0,
      loadedAccountsDataSizeLimit: 0,
    });
  });

  test("adds headroom: 10% and 1,000 compute units, data rounded up to the next 32 KiB page", () => {
    expect(computeUnitBudget(40_000)).toBe(45_000);
    expect(computeUnitBudget(12_345)).toBe(14_580);
    expect(loadedDataBudget(300_000)).toBe(10 * 32 * 1024);
    // Exactly on a page boundary: still the next page, so there's always room.
    expect(loadedDataBudget(32 * 1024)).toBe(2 * 32 * 1024);
    expect(loadedDataBudget(1)).toBe(32 * 1024);
  });

  test("a refusal while measuring it carries the program's reason and logs", async () => {
    const logs = [
      "Program log: AnchorError occurred. Error Code: StaleApproval.",
    ];
    const refusing = (async () => {
      throw new SolanaError(
        SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
        { cause: new Error("custom program error: 0x1771"), logs } as never
      );
    }) as unknown as EstimateResourceLimits;
    const error = await buildRemovePullKeyTransaction(
      { ...context, estimateResourceLimits: refusing },
      { key: newKey, approval: signed(registeredKey) }
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TransactionSimulationError);
    expect((error as Error).message).toContain("custom program error: 0x1771");
    expect((error as TransactionSimulationError).logs).toEqual(logs);
  });
});
