import { beforeAll, describe, expect, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  compressTransactionMessageUsingAddressLookupTables,
  createNoopSigner,
  createTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  verifySignature,
  type Address,
  type Instruction,
  type V1TransactionConfig,
} from "@solana/kit";
import "./test-env";
import {
  findPullKeysPda,
  getAddPullKeyInstructionAsync,
  getCancelPullKeyRecoveryInstructionAsync,
  getRegisterPullKeyInstructionAsync,
  getRemovePullKeyInstructionAsync,
  getSetPasskeyOriginInstructionAsync,
  getStartPullKeyRecoveryInstructionAsync,
} from "@/app/generated/bench";
import type { MessageSigner } from "./bench-payer";
import {
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  INSTRUCTIONS_SYSVAR_ADDRESS,
  MAX_COMPUTE_UNIT_LIMIT,
  MAX_LOADED_ACCOUNTS_DATA_SIZE,
  MAX_PRIORITY_FEE_LAMPORTS,
  MAX_TRANSACTION_SIZE,
  RelayError,
  SECP256R1_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
  relayPullKeyTransaction,
  type PullKeyAction,
  type RelayDependencies,
} from "./pull-key-relay";

const MEMBER = "6f1c7a9e-0b1d-4c55-9a51-6f7f3f0b8a10";
const LIFETIME = {
  blockhash: blockhash("11111111111111111111111111111111"),
  lastValidBlockHeight: 1_000n,
};

let payerKeys: CryptoKeyPair;
let payer: MessageSigner;
let memberKeys: CryptoKeyPair;
let wallet: Address;
let otherKeys: CryptoKeyPair;
let otherWallet: Address;

beforeAll(async () => {
  payerKeys = await generateKeyPair();
  payer = {
    address: await getAddressFromPublicKey(payerKeys.publicKey),
    sign: (message) => signBytes(payerKeys.privateKey, message),
  };
  memberKeys = await generateKeyPair();
  wallet = await getAddressFromPublicKey(memberKeys.publicKey);
  otherKeys = await generateKeyPair();
  otherWallet = await getAddressFromPublicKey(otherKeys.publicKey);
});

// ---- transactions, built the way the browser builds them -------------------------------

const approval = {
  expiresAt: 1_900_000_000n,
  clientData: { __kind: "Standard" as const },
};
const passkey = (fill: number) => new Uint8Array(33).fill(fill);
/** Stands in for a passkey check; the relay counts them, the precompile verifies them. */
const secp256r1 = (fill = 1): Instruction => ({
  programAddress: SECP256R1_PROGRAM_ADDRESS,
  data: new Uint8Array(150).fill(fill),
});
/** A setComputeUnitLimit instruction: a no-op on v1, so the relay refuses it. */
const unitLimit = (units: number): Instruction => ({
  programAddress: COMPUTE_BUDGET_PROGRAM_ADDRESS,
  data: new Uint8Array([2, ...getU32Encoder().encode(units)]),
});
/** The budget the browser sets in a v1 message's config, as measured by simulation. */
const BUDGET: V1TransactionConfig = {
  computeUnitLimit: 60_000,
  loadedAccountsDataSizeLimit: 320 * 1024,
};

const register = (owner = wallet) =>
  getRegisterPullKeyInstructionAsync({
    payer: createNoopSigner(payer.address),
    owner: createNoopSigner(owner),
    key: passkey(2),
    proof: approval,
  });
const add = (owner = wallet) =>
  getAddPullKeyInstructionAsync({
    owner: createNoopSigner(owner),
    newKey: passkey(3),
    approval,
    proof: approval,
  });
const remove = (owner = wallet) =>
  getRemovePullKeyInstructionAsync({
    owner: createNoopSigner(owner),
    key: passkey(2),
    approval,
  });
const startRecovery = (owner = wallet) =>
  getStartPullKeyRecoveryInstructionAsync({
    owner: createNoopSigner(owner),
    newKey: passkey(4),
    proof: approval,
  });
const cancelRecovery = async (owner = wallet) =>
  getCancelPullKeyRecoveryInstructionAsync({
    pullKeys: (await findPullKeysPda({ owner }))[0],
    approval,
  });

/** The instruction with one account's role changed. */
function withRole(
  instruction: Instruction,
  index: number,
  role: AccountRole
): Instruction {
  return {
    ...instruction,
    accounts: instruction.accounts?.map((meta, i) =>
      i === index ? { address: meta.address, role } : meta
    ),
  };
}

/** A base64 version 1 wire transaction, unsigned: kit's noop signers leave the signatures empty. */
function wire(
  instructions: readonly Instruction[],
  feePayer: Address = payer.address,
  budget: V1TransactionConfig | null = BUDGET
): string {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(feePayer, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  return getBase64EncodedWireTransaction(
    compileTransaction(
      budget ? setTransactionMessageConfig(budget, message) : message
    )
  );
}

const decode = (base64: string) =>
  getTransactionDecoder().decode(getBase64Encoder().encode(base64));

/** The transaction with one signer's signature filled in, as a browser would. */
async function signedBy(base64: string, signer: Address, keys: CryptoKeyPair) {
  const transaction = decode(base64);
  const signature = await signBytes(keys.privateKey, transaction.messageBytes);
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: { ...transaction.signatures, [signer]: signature },
  });
}

// ---- the relay's surroundings ---------------------------------------------------------------

function setup(overrides: Partial<RelayDependencies> = {}) {
  const calls = { simulated: [] as string[], sent: 0, confirmed: 0 };
  const deps: RelayDependencies = {
    memberWallet: async (memberId) => (memberId === MEMBER ? wallet : null),
    benchPayer: payer,
    allow: () => true,
    signAsMember: async (_memberId, _wallet, message) =>
      signBytes(memberKeys.privateKey, message),
    rpc: {
      simulate: async (transaction) => {
        calls.simulated.push(transaction);
        return { err: null, logs: ["Program log: ok"] };
      },
      send: async () => {
        calls.sent += 1;
      },
      confirm: async () => {
        calls.confirmed += 1;
        return { err: null };
      },
    },
    ...overrides,
  };
  return { deps, calls };
}

const relay = (transaction: string, overrides?: Partial<RelayDependencies>) =>
  relayPullKeyTransaction(
    { memberId: MEMBER, transaction },
    setup(overrides).deps
  );

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toBeInstanceOf(RelayError);
  return error as RelayError;
}

// ---- tests ------------------------------------------------------------------------------------

describe("the relay accepts exactly the five pull-key changes", () => {
  const cases: Array<[PullKeyAction, () => Promise<Instruction[]>, boolean]> = [
    ["registerPullKey", async () => [secp256r1(), await register()], true],
    ["addPullKey", async () => [secp256r1(1), secp256r1(2), await add()], true],
    ["removePullKey", async () => [secp256r1(), await remove()], true],
    [
      "startPullKeyRecovery",
      async () => [secp256r1(), await startRecovery()],
      true,
    ],
    [
      "cancelPullKeyRecovery",
      async () => [secp256r1(), await cancelRecovery()],
      false,
    ],
  ];
  for (const [action, build, ownerSigns] of cases) {
    test(`${action}: signed, simulated, sent and confirmed`, async () => {
      const { deps, calls } = setup();
      const result = await relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(await build()) },
        deps
      );
      expect(result.action).toBe(action);
      expect(calls.simulated).toHaveLength(1);
      expect([calls.sent, calls.confirmed]).toEqual([1, 1]);

      const relayed = decode(calls.simulated[0]);
      expect(result.signature).toBe(getSignatureFromTransaction(relayed));
      expect(
        await verifySignature(
          payerKeys.publicKey,
          relayed.signatures[payer.address]!,
          relayed.messageBytes
        )
      ).toBe(true);
      if (ownerSigns) {
        expect(
          await verifySignature(
            memberKeys.publicKey,
            relayed.signatures[wallet]!,
            relayed.messageBytes
          )
        ).toBe(true);
      } else {
        expect(Object.keys(relayed.signatures)).toEqual([payer.address]);
      }
    });
  }

  test("with the budget at the caps, a priority fee included", async () => {
    const atTheCaps = wire([secp256r1(), await register()], payer.address, {
      computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE,
      priorityFeeLamports: MAX_PRIORITY_FEE_LAMPORTS,
    });
    expect((await relay(atTheCaps)).action).toBe("registerPullKey");
  });

  test("signed by the member in the browser, as in production (no dev signer)", async () => {
    const transaction = await signedBy(
      wire([secp256r1(), await remove()]),
      wallet,
      memberKeys
    );
    const { deps, calls } = setup({ signAsMember: undefined });
    await relayPullKeyTransaction({ memberId: MEMBER, transaction }, deps);
    const relayed = decode(calls.simulated[0]);
    expect(relayed.signatures[wallet]).toEqual(
      decode(transaction).signatures[wallet]
    );
  });
});

describe("the relay refuses everything else", () => {
  test("a fee payer other than Bench's payer", async () => {
    const error = await refusal(
      relay(wire([secp256r1(), await register()], wallet))
    );
    expect(error.code).toBe("bad_transaction");
    expect(error.message).toMatch(/fee payer/);
  });

  test("an extra or unknown instruction, before or after the Bench instruction", async () => {
    const transfer: Instruction = {
      programAddress: SYSTEM_PROGRAM_ADDRESS,
      accounts: [
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: otherWallet, role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array([2, 0, 0, 0, ...getU64Encoder().encode(1_000_000n)]),
    };
    for (const instructions of [
      [secp256r1(), transfer, await register()],
      [secp256r1(), await register(), transfer],
      [transfer, secp256r1(), await register()],
    ]) {
      expect((await refusal(relay(wire(instructions)))).code).toBe(
        "bad_transaction"
      );
    }
  });

  test("a Bench instruction that isn't a pull-key change", async () => {
    const setOrigin = await getSetPasskeyOriginInstructionAsync({
      admin: createNoopSigner(wallet),
      passkeyOrigin: new TextEncoder().encode("https://example.com"),
    });
    const error = await refusal(relay(wire([secp256r1(), setOrigin])));
    expect(error.message).toMatch(/isn't a pull-key change/);
  });

  test("two Bench instructions", async () => {
    const error = await refusal(
      relay(wire([secp256r1(), await remove(), secp256r1(), await remove()]))
    );
    expect(error.code).toBe("bad_transaction");
    expect(
      (
        await refusal(
          relay(wire([secp256r1(), await remove(), await remove()]))
        )
      ).code
    ).toBe("bad_transaction");
  });

  test("the wrong number of passkey checks", async () => {
    for (const instructions of [
      [await register()],
      [secp256r1(), secp256r1(), await register()],
      [secp256r1(), await add()],
      [secp256r1(), secp256r1(), await remove()],
      [secp256r1(), secp256r1(), await cancelRecovery()],
    ]) {
      const error = await refusal(relay(wire(instructions)));
      expect(error.message).toMatch(/needs exactly \d passkey check/);
    }
  });

  test("another wallet, or another wallet's pull-keys account", async () => {
    for (const instruction of [
      await register(otherWallet),
      await startRecovery(otherWallet),
      await cancelRecovery(otherWallet),
    ]) {
      expect(
        (await refusal(relay(wire([secp256r1(), instruction])))).code
      ).toBe("wrong_wallet");
    }
  });

  test("an unexpected signer", async () => {
    const extraSigner = withRole(
      await cancelRecovery(),
      0,
      AccountRole.READONLY_SIGNER
    );
    expect(
      (await refusal(relay(wire([secp256r1(), extraSigner])))).message
    ).toMatch(/unexpected signers/);
  });

  test("a writable account it doesn't need", async () => {
    const writableGlobal = withRole(
      await cancelRecovery(),
      0,
      AccountRole.WRITABLE
    );
    expect(
      (await refusal(relay(wire([secp256r1(), writableGlobal])))).message
    ).toMatch(/writable/);
  });

  test("any message that isn't version 1: legacy, v0, v0 with address lookup tables", async () => {
    const instructions = [secp256r1(), await register()];
    const legacy = pipe(
      createTransactionMessage({ version: "legacy" }),
      (m) => setTransactionMessageFeePayer(payer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
      (m) => appendTransactionMessageInstructions(instructions, m)
    );
    const v0 = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(payer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
      (m) => appendTransactionMessageInstructions(instructions, m)
    );
    const withTable = compressTransactionMessageUsingAddressLookupTables(v0, {
      [otherWallet]: [INSTRUCTIONS_SYSVAR_ADDRESS],
    });
    for (const transaction of [
      getBase64EncodedWireTransaction(compileTransaction(legacy)),
      getBase64EncodedWireTransaction(compileTransaction(v0)),
      getBase64EncodedWireTransaction(compileTransaction(withTable)),
    ]) {
      const error = await refusal(relay(transaction));
      expect(error.message).toMatch(/version 1/);
    }
  });

  test("a budget that's missing, over the caps or asks for more heap", async () => {
    const { computeUnitLimit, loadedAccountsDataSizeLimit } = BUDGET;
    for (const budget of [
      null,
      { loadedAccountsDataSizeLimit },
      { computeUnitLimit },
      { computeUnitLimit: 0, loadedAccountsDataSizeLimit },
      {
        computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT + 1,
        loadedAccountsDataSizeLimit,
      },
      {
        computeUnitLimit,
        loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE + 1,
      },
      { ...BUDGET, priorityFeeLamports: MAX_PRIORITY_FEE_LAMPORTS + 1n },
      { ...BUDGET, heapSize: 64 * 1024 },
    ]) {
      const transaction = wire(
        [secp256r1(), await register()],
        payer.address,
        budget
      );
      expect((await refusal(relay(transaction))).code).toBe("bad_transaction");
    }
  });

  test("ComputeBudget instructions anywhere: no-ops on v1, so nothing rides along", async () => {
    for (const instructions of [
      [unitLimit(1_000), secp256r1(), await register()],
      [secp256r1(), unitLimit(1_000), await register()],
    ]) {
      expect((await refusal(relay(wire(instructions)))).code).toBe(
        "bad_transaction"
      );
    }
  });

  test("anything that isn't one transaction", async () => {
    expect((await refusal(relay("not base64!"))).code).toBe("bad_transaction");
    expect(
      (
        await refusal(
          relay(getBase64Decoder().decode(new Uint8Array(40).fill(9)))
        )
      ).code
    ).toBe("bad_transaction");
    const tooLarge = await refusal(
      relay(getBase64Decoder().decode(new Uint8Array(MAX_TRANSACTION_SIZE + 1)))
    );
    expect(tooLarge.message).toMatch(/too large/);
    const extended = new Uint8Array([
      ...getBase64Encoder().encode(wire([secp256r1(), await register()])),
      0,
    ]);
    expect(
      (await refusal(relay(getBase64Decoder().decode(extended)))).message
    ).toMatch(/unexpected bytes/);
  });

  test("a member signature that doesn't verify, or none without a dev signer", async () => {
    const unsigned = wire([secp256r1(), await remove()]);
    const forged = await signedBy(unsigned, wallet, otherKeys);
    expect(
      (await refusal(relay(forged, { signAsMember: undefined }))).message
    ).toMatch(/invalid/);
    expect(
      (await refusal(relay(unsigned, { signAsMember: undefined }))).message
    ).toMatch(/missing/);
    const refusingSigner = async () => {
      throw new Error("not a dev wallet");
    };
    expect(
      (await refusal(relay(unsigned, { signAsMember: refusingSigner }))).message
    ).toMatch(/missing/);
  });
});

describe("around the checks", () => {
  test("an unknown member, before anything is checked or sent", async () => {
    const { deps, calls } = setup();
    const transaction = wire([secp256r1(), await register()]);
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: "00000000-0000-4000-8000-000000000000", transaction },
        deps
      )
    );
    expect(error.code).toBe("unknown_member");
    expect(calls.simulated).toHaveLength(0);
  });

  test("too many requests", async () => {
    const { deps, calls } = setup({ allow: () => false });
    const transaction = wire([secp256r1(), await register()]);
    expect(
      (
        await refusal(
          relayPullKeyTransaction({ memberId: MEMBER, transaction }, deps)
        )
      ).code
    ).toBe("rate_limited");
    expect(calls.simulated).toHaveLength(0);
  });

  test("a failed simulation returns its logs and sends nothing", async () => {
    let sent = 0;
    const error = await refusal(
      relay(wire([secp256r1(), await register()]), {
        rpc: {
          simulate: async () => ({
            err: { InstructionError: [1, { Custom: 6000 }] },
            logs: ["Program log: refused"],
          }),
          send: async () => {
            sent += 1;
          },
          confirm: async () => ({ err: null }),
        },
      })
    );
    expect(error.code).toBe("simulation_failed");
    expect(error.logs).toEqual(["Program log: refused"]);
    expect(sent).toBe(0);
  });

  test("a failed send, a failed transaction or no confirmation", async () => {
    const ok = {
      simulate: async () => ({ err: null, logs: [] }),
      send: async () => {},
      confirm: async () => ({ err: null }),
    };
    for (const rpc of [
      {
        ...ok,
        send: async () => {
          throw new Error("rejected");
        },
      },
      {
        ...ok,
        confirm: async () => ({ err: { InstructionError: [1, "Custom"] } }),
      },
      {
        ...ok,
        confirm: async () => {
          throw new Error("timeout");
        },
      },
    ]) {
      expect(
        (await refusal(relay(wire([secp256r1(), await register()]), { rpc })))
          .code
      ).toBe("send_failed");
    }
  });
});
