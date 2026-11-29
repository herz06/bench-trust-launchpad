import { afterEach, beforeAll, describe, expect, test } from "bun:test";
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
  getBase58Decoder,
  getBase64Decoder,
  getAddressEncoder,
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
  type Signature,
  type SignatureBytes,
  type V1TransactionConfig,
} from "@solana/kit";
import { SECRET_RPC_URL } from "./test-env";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  getCancelPullKeyRecoveryInstructionAsync,
  getRegisterPullKeyInstructionAsync,
  getSetPasskeyOriginInstructionAsync,
  getStartPullKeyRecoveryInstructionAsync,
} from "@/app/generated/bench";
import { KeyApprovalStep, type KeyApprovalTerms } from "../pull-keys/encoding";
import {
  approvalInstruction,
  ED25519_PROGRAM_ADDRESS,
  signApproval,
  signKeyApproval,
} from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import {
  checkPullKeyTransaction,
  COMPUTE_BUDGET_PROGRAM_ADDRESS,
  FOLLOW_EXPIRY_GRACE_MS,
  FOLLOW_LIMIT_MS,
  FOLLOW_POLL_INTERVAL_MS,
  followSentChange,
  INSTRUCTIONS_SYSVAR_ADDRESS,
  MAX_COMPUTE_UNIT_LIMIT,
  MAX_LOADED_ACCOUNTS_DATA_SIZE,
  MAX_TRANSACTION_SIZE,
  PASSKEY_EXPIRY_MARGIN,
  RelayError,
  SECP256R1_PROGRAM_ADDRESS,
  STATUS,
  SYSTEM_PROGRAM_ADDRESS,
  relayPullKeyTransaction,
  type PullKeyAction,
  type RelayDependencies,
  type RelayErrorCode,
  type RelayStatusRpc,
} from "./pull-key-relay";
import { createInFlight } from "./rate-limit";
import { createRelayRpc, RELAY_STATUS_TIMEOUT_MS } from "./relay-rpc";
import { SIMULATION_PASSED, silentNode } from "./test-silent-node";
import {
  encodeSignaturesFirst,
  encodeV1,
  LONE_FEE_BIT_VARIANTS,
  parseV1,
  resign,
  withLoneFeeBit,
  type V1,
} from "../testing/v1-wire";
import { PAYER_COSTS } from "./payer-kinds";

/** Stands for the server's RPC URL, which may carry an API key: no error text may repeat it. */
const SECRET = SECRET_RPC_URL;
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
/** Bench's approval key, and a key that isn't it. */
let approvalKey: MessageSigner;
let notTheApprovalKey: MessageSigner;

/** The chain's clock, as the relay reads it. */
const CHAIN_NOW = 1_899_999_000n;

async function signerOf(keys: CryptoKeyPair): Promise<MessageSigner> {
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

beforeAll(async () => {
  payerKeys = await generateKeyPair();
  payer = await signerOf(payerKeys);
  approvalKey = await signerOf(await generateKeyPair());
  notTheApprovalKey = await signerOf(await generateKeyPair());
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
/** A compressed key from a fill byte: 0x02 or 0x03 first, as the program stores keys. */
const passkey = (fill: number) => {
  const key = new Uint8Array(33).fill(fill);
  key[0] = 2 + (fill % 2);
  return key;
};
/**
 * Stands in for a passkey check of one signature (its first byte); the
 * relay counts them, the precompile verifies them.
 */
const secp256r1 = (fill = 1, signatures = 1): Instruction => {
  const data = new Uint8Array(150).fill(fill);
  data[0] = signatures;
  return { programAddress: SECP256R1_PROGRAM_ADDRESS, data };
};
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

/**
 * Bench's approval of a key, as POST /api/pull-keys/approval signs it
 * (approval-signer.ts): by default of register()'s key for the first key,
 * for the member's wallet and this program, 240 seconds ahead of the
 * chain's clock, signed with Bench's approval key.
 */
async function benchApproval(
  terms: Partial<KeyApprovalTerms> = {},
  by: MessageSigner = approvalKey
): Promise<Instruction> {
  return approvalInstruction(
    await signKeyApproval(
      {
        programId: BENCH_PROGRAM_ADDRESS,
        owner: wallet,
        key: passkey(2),
        step: KeyApprovalStep.FirstKey,
        expiresAt: CHAIN_NOW + 240n,
        ...terms,
      },
      by
    )
  );
}
/** Bench's approval of startRecovery()'s key, as a replacement. */
const replacementApproval = (terms: Partial<KeyApprovalTerms> = {}) =>
  benchApproval({
    key: passkey(4),
    step: KeyApprovalStep.Replacement,
    ...terms,
  });
/** A first key as the browser builds it: Bench's approval, the key's proof, register_pull_key. */
const registering = async (owner = wallet) => [
  await benchApproval(),
  secp256r1(),
  await register(owner),
];
/** A replacement as the browser builds it. */
const replacing = async (owner = wallet) => [
  await replacementApproval(),
  secp256r1(),
  await startRecovery(owner),
];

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
  const calls = {
    simulated: [] as string[],
    sent: 0,
    sentWires: [] as string[],
    confirmed: 0,
  };
  const deps: RelayDependencies = {
    memberWallet: async (memberId) => (memberId === MEMBER ? wallet : null),
    benchPayer: payer,
    approvalSigner: async () => approvalKey.address,
    chainTime: async () => CHAIN_NOW,
    // This server's clock agrees with the chain's.
    serverTime: () => CHAIN_NOW,
    allow: () => true,
    signAsMember: async (_memberId, _wallet, message) =>
      signBytes(memberKeys.privateKey, message),
    rpc: {
      simulate: async (transaction) => {
        calls.simulated.push(transaction);
        return { err: null, logs: ["Program log: ok"] };
      },
      send: async (transaction) => {
        calls.sent += 1;
        calls.sentWires.push(transaction);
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

describe("the relay accepts exactly the three pull-key changes", () => {
  const cases: Array<[PullKeyAction, () => Promise<Instruction[]>, boolean]> = [
    ["registerPullKey", () => registering(), true],
    ["startPullKeyRecovery", () => replacing(), true],
    [
      "cancelPullKeyRecovery",
      async () => [secp256r1(), await cancelRecovery()],
      false,
    ],
  ];
  for (const [action, build, ownerSigns] of cases) {
    test(`${action}: simulated as the member signed it, then signed by Bench's payer, sent and confirmed`, async () => {
      const { deps, calls } = setup();
      const result = await relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(await build()) },
        deps
      );
      expect(result.action).toBe(action);
      expect(calls.simulated).toHaveLength(1);
      expect([calls.sent, calls.confirmed]).toEqual([1, 1]);

      // The simulation had the member's signature and no other: Bench's
      // payer signs only what passed it.
      const simulated = decode(calls.simulated[0]);
      expect(simulated.signatures[payer.address]).toBeNull();
      const relayed = decode(calls.sentWires[0]);
      expect(relayed.messageBytes).toEqual(simulated.messageBytes);
      if (ownerSigns)
        expect(simulated.signatures[wallet]).toEqual(
          relayed.signatures[wallet]
        );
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

  test("with the budget at the caps", async () => {
    const atTheCaps = wire(await registering(), payer.address, {
      computeUnitLimit: MAX_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: MAX_LOADED_ACCOUNTS_DATA_SIZE,
    });
    expect((await relay(atTheCaps)).action).toBe("registerPullKey");
  });

  test("refuses any priority fee: Bench pays the fee, and its pages set none", async () => {
    for (const priorityFeeLamports of [0n, 1n, 20_000n]) {
      const transaction = wire([secp256r1(), await register()], payer.address, {
        ...BUDGET,
        priorityFeeLamports,
      });
      const refused = await refusal(relay(transaction));
      expect(refused.code).toBe("bad_transaction");
      expect(refused.message).toContain("priority fee");
    }
  });

  test("signed by the member in the browser, as in production (no dev signer)", async () => {
    const transaction = await signedBy(
      wire(await replacing()),
      wallet,
      memberKeys
    );
    const { deps, calls } = setup({ signAsMember: undefined });
    await relayPullKeyTransaction({ memberId: MEMBER, transaction }, deps);
    const relayed = decode(calls.sentWires[0]);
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

  // One pull key per owner since 2026-11-28: the program has no
  // add_pull_key or remove_pull_key any more, and nor does the relay.
  test("the removed add_pull_key and remove_pull_key: not a pull-key change", async () => {
    const removed = [
      new Uint8Array([5, 50, 116, 85, 246, 206, 180, 138]),
      new Uint8Array([173, 191, 128, 223, 75, 95, 63, 149]),
    ];
    const [global] = await findGlobalPda();
    const [pullKeys] = await findPullKeysPda({ owner: wallet });
    for (const discriminator of removed) {
      const instruction: Instruction = {
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: [
          { address: wallet, role: AccountRole.READONLY_SIGNER },
          { address: global, role: AccountRole.READONLY },
          { address: pullKeys, role: AccountRole.WRITABLE },
          { address: INSTRUCTIONS_SYSVAR_ADDRESS, role: AccountRole.READONLY },
        ],
        data: new Uint8Array([...discriminator, ...new Uint8Array(64)]),
      };
      const error = await refusal(relay(wire([secp256r1(), instruction])));
      expect(error.code).toBe("bad_transaction");
      expect(error.message).toMatch(/isn't a pull-key change/);
    }
  });

  test("two Bench instructions", async () => {
    const error = await refusal(
      relay(
        wire([
          secp256r1(),
          await startRecovery(),
          secp256r1(),
          await startRecovery(),
        ])
      )
    );
    expect(error.code).toBe("bad_transaction");
    expect(
      (
        await refusal(
          relay(
            wire([secp256r1(), await startRecovery(), await startRecovery()])
          )
        )
      ).code
    ).toBe("bad_transaction");
  });

  test("the wrong number of passkey checks", async () => {
    for (const instructions of [
      [await register()],
      [secp256r1(), secp256r1(), await register()],
      [secp256r1(), secp256r1(), await cancelRecovery()],
    ]) {
      const error = await refusal(relay(wire(instructions)));
      expect(error.message).toMatch(/needs exactly \d passkey check/);
    }
  });

  test("another wallet, or another wallet's pull-keys account", async () => {
    for (const instructions of [
      await registering(otherWallet),
      await replacing(otherWallet),
      [secp256r1(), await cancelRecovery(otherWallet)],
    ]) {
      expect((await refusal(relay(wire(instructions)))).code).toBe(
        "wrong_wallet"
      );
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
      { ...BUDGET, priorityFeeLamports: 20_001n },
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
    const unsigned = wire(await replacing());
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

describe("what kit reads, but a cluster wouldn't take or kit can't write back: refused as bad_transaction, before anything is signed", () => {
  /** The transaction rewritten by `edit`, then signed by the member. */
  async function rewritten(base64: string, edit: (tx: V1) => V1) {
    const parsed = parseV1(Uint8Array.from(getBase64Encoder().encode(base64)));
    if (!parsed.ok) throw new Error(parsed.why);
    const tx = await resign(edit(parsed.tx), [
      { address: wallet, keys: memberKeys },
    ]);
    return getBase64Decoder().decode(encodeV1(tx));
  }
  /** `tx` with `address` added as the last static account, read-only (indices before it don't move). */
  const withAccount = (tx: V1, address: Uint8Array): V1 => ({
    ...tx,
    accounts: [...tx.accounts, address],
    header: {
      ...tx.header,
      readonlyNonSigners: tx.header.readonlyNonSigners + 1,
    },
  });
  async function refusedBeforeSigning(transaction: string, message: RegExp) {
    const { deps, calls } = setup();
    const signed: Uint8Array[] = [];
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: MEMBER, transaction },
        {
          ...deps,
          benchPayer: {
            address: payer.address,
            sign: (bytes) => (signed.push(bytes), payer.sign(bytes)),
          },
        }
      )
    );
    expect([error.code, error.status]).toEqual(["bad_transaction", 400]);
    expect(error.message).toMatch(message);
    expect([signed.length, calls.simulated.length, calls.sent]).toEqual([
      0, 0, 0,
    ]);
  }

  test("an address among the signers twice: kit can't write it back, and the answer is 400, not the route's 502", async () => {
    const transaction = await rewritten(
      wire([secp256r1(), await startRecovery()]),
      (tx) => {
        // The wallet again, as a read-only signer: every index moves up by one.
        const at = tx.header.signers;
        const move = (index: number) => (index >= at ? index + 1 : index);
        return {
          ...tx,
          header: {
            ...tx.header,
            signers: tx.header.signers + 1,
            readonlySigners: tx.header.readonlySigners + 1,
          },
          accounts: [
            ...tx.accounts.slice(0, at),
            tx.accounts[1],
            ...tx.accounts.slice(at),
          ],
          instructions: tx.instructions.map((ix) => ({
            ...ix,
            program: move(ix.program),
            accounts: ix.accounts.map(move),
          })),
          signatures: [...tx.signatures, new Uint8Array(64)],
        };
      }
    );
    await refusedBeforeSigning(transaction, /can't be read/);
  });

  test("a version 1 message behind a signatures-first count, the layout of legacy and version 0: kit reads it the legacy way, and it is refused", async () => {
    const signed = Uint8Array.from(
      getBase64Encoder().encode(
        await signedBy(
          wire([secp256r1(), await startRecovery()]),
          wallet,
          memberKeys
        )
      )
    );
    const parsed = parseV1(signed);
    if (!parsed.ok) throw new Error(parsed.why);
    const message = signed.subarray(0, parsed.messageLength);
    const signaturesFirst = getBase64Decoder().decode(
      encodeSignaturesFirst(message, parsed.tx.signatures)
    );
    const { deps, calls } = setup();
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: MEMBER, transaction: signaturesFirst },
        deps
      )
    );
    expect([error.code, error.status]).toEqual(["bad_transaction", 400]);
    expect(calls.simulated).toHaveLength(0);
  });

  test("no required signature at all", async () => {
    const transaction = await rewritten(
      wire([secp256r1(), await cancelRecovery()]),
      (tx) => ({
        ...tx,
        header: { ...tx.header, signers: 0, readonlySigners: 0 },
        signatures: [],
      })
    );
    await refusedBeforeSigning(transaction, /can't be read/);
  });

  test("config mask bits no setting has (bits 5 to 31), which kit reads past and writes back unchanged", async () => {
    for (const bit of [5, 6, 17, 31]) {
      const transaction = await rewritten(
        wire([secp256r1(), await register()]),
        (tx) => ({ ...tx, configMask: (tx.configMask | (1 << bit)) >>> 0 })
      );
      await refusedBeforeSigning(transaction, /bits no setting has/);
    }
  });

  test("half a priority fee: one of the fee's two mask bits, with 0, 4 or 8 value bytes (the second review's T3), refused before anything is simulated or signed", async () => {
    for (const variant of LONE_FEE_BIT_VARIANTS)
      for (const change of [
        wire([secp256r1(), await register()]),
        wire([secp256r1(), await startRecovery()]),
      ]) {
        const transaction = await rewritten(change, (tx) =>
          withLoneFeeBit(tx, variant)
        );
        await refusedBeforeSigning(transaction, /half a priority fee/);
      }
  });

  test("an instruction index past the accounts, which kit decompiles to nothing", async () => {
    const past = (tx: V1) => tx.accounts.length;
    for (const edit of [
      // An account of the Bench instruction.
      (tx: V1): V1 => ({
        ...tx,
        instructions: tx.instructions.map((ix, i) =>
          i === tx.instructions.length - 1
            ? { ...ix, accounts: [...ix.accounts.slice(0, -1), past(tx)] }
            : ix
        ),
      }),
      // A program.
      (tx: V1): V1 => ({
        ...tx,
        instructions: tx.instructions.map((ix, i) =>
          i === 0 ? { ...ix, program: past(tx) + 3 } : ix
        ),
      }),
    ]) {
      const transaction = await rewritten(
        wire([secp256r1(), await startRecovery()]),
        edit
      );
      await refusedBeforeSigning(transaction, /doesn't have/);
    }
  });

  test("an account named twice outside the signers, which passes every other check", async () => {
    const [pullKeys] = await findPullKeysPda({ owner: wallet });
    const transaction = await rewritten(
      wire([secp256r1(), await startRecovery()]),
      (tx) =>
        withAccount(tx, Uint8Array.from(getAddressEncoder().encode(pullKeys)))
    );
    await refusedBeforeSigning(transaction, /twice/);
  });

  test("a read-only fee payer, and header counts beyond the accounts", async () => {
    for (const edit of [
      (tx: V1): V1 => ({
        ...tx,
        header: { ...tx.header, readonlySigners: tx.header.signers },
      }),
      (tx: V1): V1 => ({
        ...tx,
        header: { ...tx.header, readonlyNonSigners: tx.accounts.length },
      }),
    ]) {
      const transaction = await rewritten(
        wire([secp256r1(), await register()]),
        edit
      );
      await refusedBeforeSigning(transaction, /header/);
    }
  });

  test("a passkey check of other than one signature, as the program refuses it (passkey.rs), or of no data", async () => {
    for (const count of [0, 2, 255]) {
      await refusedBeforeSigning(
        wire([secp256r1(1, count), await register()]),
        /exactly one signature/
      );
      await refusedBeforeSigning(
        wire([secp256r1(1, count), await cancelRecovery()]),
        /exactly one signature/
      );
    }
    await refusedBeforeSigning(
      wire([{ programAddress: SECP256R1_PROGRAM_ADDRESS }, await register()]),
      /exactly one signature/
    );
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
      relay(wire(await registering()), {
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

  test("a simulation the RPC didn't answer: simulation_unavailable, and nothing is sent", async () => {
    const { deps, calls } = setup({
      rpc: {
        simulate: async () => {
          throw new Error(`no answer from ${SECRET}`);
        },
        send: async () => {
          throw new Error("sent anyway");
        },
        confirm: async () => ({ err: null }),
      },
    });
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(await replacing()) },
        deps
      )
    );
    expect([error.code, error.status]).toEqual(["simulation_unavailable", 503]);
    expect(error.message).toBe(
      "The RPC didn't answer the simulation; nothing was sent"
    );
    expect(error.message).not.toContain(SECRET);
    // Nothing went out, so nothing is left to follow.
    expect(error.sent).toBeUndefined();
    expect(calls.sent).toBe(0);
  });

  test("a failed send, a confirmation that didn't come in time, a change the program refused: each its own code, and what may still land says how to follow it", async () => {
    const ok = {
      simulate: async () => ({ err: null, logs: [] }),
      send: async () => {},
      confirm: async () => ({ err: null }),
    };
    const cases: Array<{
      rpc: RelayDependencies["rpc"];
      code: RelayErrorCode;
      status: number;
      message: string;
      mayLand: boolean;
    }> = [
      {
        rpc: {
          ...ok,
          send: async () => {
            throw new Error(`rejected by ${SECRET}`);
          },
        },
        code: "send_failed",
        status: 502,
        message:
          "Sending the transaction failed; it may have reached the network",
        mayLand: true,
      },
      {
        rpc: {
          ...ok,
          confirm: async () => {
            throw new Error(`timeout at ${SECRET}`);
          },
        },
        code: "not_confirmed",
        status: 504,
        message:
          "The transaction was sent, and wasn't confirmed in time; it may still land",
        mayLand: true,
      },
      {
        rpc: {
          ...ok,
          confirm: async () => ({ err: { InstructionError: [1, "Custom"] } }),
        },
        code: "failed_on_chain",
        status: 422,
        message:
          "The pull-key change landed, and the program refused it; nothing changed",
        mayLand: false,
      },
    ];
    for (const { rpc, code, status, message, mayLand } of cases) {
      const transaction = wire(await replacing());
      const simulated: string[] = [];
      const handedOn: string[] = [];
      const { deps } = setup({
        rpc: {
          ...rpc,
          simulate: async (relayed) => {
            simulated.push(relayed);
            return rpc.simulate(relayed);
          },
          send: async (relayed) => {
            handedOn.push(relayed);
            return rpc.send(relayed);
          },
        },
      });
      const error = await refusal(
        relayPullKeyTransaction({ memberId: MEMBER, transaction }, deps)
      );
      expect({ code: error.code, status: error.status }).toEqual({
        code,
        status,
      });
      expect(error.message).toBe(message);
      expect(error.message).not.toContain(SECRET);
      expect(simulated).toHaveLength(1);
      expect(handedOn).toHaveLength(1);
      if (mayLand) {
        // The change itself: its signature, as the relay signed it, and the
        // blockhash it can land with. Nothing of the member or the wallet.
        expect(error.sent).toEqual({
          action: "startPullKeyRecovery",
          signature: getSignatureFromTransaction(decode(handedOn[0])),
          blockhash: LIFETIME.blockhash,
        });
      } else {
        expect(error.sent).toBeUndefined();
      }
    }
  });

  test("every code has its status", () => {
    expect(STATUS).toEqual({
      bad_request: 400,
      forbidden: 403,
      signed_out: 401,
      not_in_network: 403,
      not_set_up: 403,
      unknown_member: 404,
      bad_transaction: 400,
      wrong_wallet: 403,
      rate_limited: 429,
      change_pending: 409,
      missing_approval: 400,
      bad_approval: 400,
      approval_expired: 400,
      approval_unavailable: 503,
      passkey_approval_expired: 400,
      simulation_failed: 422,
      simulation_unavailable: 503,
      over_budget: 503,
      send_failed: 502,
      not_confirmed: 504,
      failed_on_chain: 422,
    });
    expect(new RelayError("not_confirmed", "late").status).toBe(504);
  });

  test("a change it confirmed carries its blockhash out of the checks", async () => {
    const transaction = decode(wire([secp256r1(), await cancelRecovery()]));
    const [global] = await findGlobalPda();
    const [pullKeys] = await findPullKeysPda({ owner: wallet });
    expect(
      checkPullKeyTransaction(transaction, {
        benchPayer: payer.address,
        wallet,
        global,
        pullKeys,
      })
    ).toEqual({
      action: "cancelPullKeyRecovery",
      ownerSigns: false,
      blockhash: LIFETIME.blockhash,
      approval: null,
      // The passkey approval's own expiry, held to the chain's clock (H-15).
      passkeyExpiries: [approval.expiresAt],
    });
  });
});

describe("Bench's payer signs only what passed the simulation", () => {
  test("a simulation that failed, or that the RPC didn't answer: Bench's payer signed nothing, and nothing was sent", async () => {
    for (const simulate of [
      async () => ({
        err: { InstructionError: [1, { Custom: 6000 }] },
        logs: ["Program log: refused"],
      }),
      async (): Promise<never> => {
        throw new Error("no answer");
      },
    ]) {
      const signed: Uint8Array[] = [];
      let sent = 0;
      const { deps } = setup({
        benchPayer: {
          address: payer.address,
          sign: (message) => (signed.push(message), payer.sign(message)),
        },
        rpc: {
          simulate,
          send: async () => {
            sent += 1;
          },
          confirm: async () => ({ err: null }),
        },
      });
      const error = await refusal(
        relayPullKeyTransaction(
          {
            memberId: MEMBER,
            transaction: wire(await replacing()),
          },
          deps
        )
      );
      expect(["simulation_failed", "simulation_unavailable"]).toContain(
        error.code
      );
      expect([signed.length, sent]).toEqual([0, 0]);
    }
  });

  test("Bench's payer's own signature is checked before the send: one that doesn't verify sends nothing, and leaves nothing to follow", async () => {
    const { deps, calls } = setup({
      benchPayer: {
        address: payer.address,
        sign: async () => new Uint8Array(64).fill(1) as SignatureBytes,
      },
    });
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(await replacing()) },
        deps
      )
    );
    expect([error.code, error.message]).toEqual([
      "send_failed",
      "Bench's payer couldn't sign",
    ]);
    expect(error.sent).toBeUndefined();
    expect([calls.simulated.length, calls.sent]).toEqual([1, 0]);
  });

  test("a dev signer's signature is checked too, since the simulation checks none", async () => {
    const { deps, calls } = setup({
      signAsMember: async (_memberId, _wallet, message) =>
        signBytes(otherKeys.privateKey, message),
    });
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(await replacing()) },
        deps
      )
    );
    expect([error.code, error.message]).toEqual([
      "bad_transaction",
      "The member's signature is invalid",
    ]);
    expect([calls.simulated.length, calls.sent]).toEqual([0, 0]);
  });
});

describe("Bench's payer budget (the verification round's N-07)", () => {
  type Asked = { kind: string; memberId: string; lamports: bigint };
  const budget = (verdict: () => Promise<string>) => {
    const asked: Asked[] = [];
    return {
      asked,
      payerBudget: {
        reserve: async (kind: string, memberId: string, lamports: bigint) => {
          asked.push({ kind, memberId, lamports });
          return (await verdict()) as "ok" | "over_day" | "over_member";
        },
      } as unknown as NonNullable<RelayDependencies["payerBudget"]>,
    };
  };

  test("a first key asks for its account's rent and fees, a replacement for its fees, and a cancel asks nothing", async () => {
    const cases: Array<[() => Promise<Instruction[]>, Asked | null]> = [
      [
        () => registering(),
        {
          kind: "first_pull_key",
          memberId: MEMBER,
          lamports: PAYER_COSTS.firstPullKey,
        },
      ],
      [
        () => replacing(),
        {
          kind: "pull_key_change",
          memberId: MEMBER,
          lamports: PAYER_COSTS.pullKeyChange,
        },
      ],
      [async () => [secp256r1(), await cancelRecovery()], null],
    ];
    for (const [build, expected] of cases) {
      const { asked, payerBudget } = budget(async () => "ok");
      await relay(wire(await build()), { payerBudget });
      expect(asked).toEqual(expected ? [expected] : []);
    }
  });

  test("over the day's total, over the member's own amount, or a budget that can't be read: over_budget, 503, and Bench's payer signed nothing and nothing was sent", async () => {
    for (const build of [() => registering(), () => replacing()])
      for (const verdict of [
        async () => "over_day",
        async () => "over_member",
        async (): Promise<string> => {
          throw new Error("the database didn't answer");
        },
      ]) {
        const signed: Uint8Array[] = [];
        const { payerBudget } = budget(verdict);
        const { deps, calls } = setup({
          payerBudget,
          benchPayer: {
            address: payer.address,
            sign: (message) => (signed.push(message), payer.sign(message)),
          },
        });
        const error = await refusal(
          relayPullKeyTransaction(
            { memberId: MEMBER, transaction: wire(await build()) },
            deps
          )
        );
        expect([error.code, error.status]).toEqual(["over_budget", 503]);
        expect([signed.length, calls.sent]).toEqual([0, 0]);
      }
  });

  test("asked only once the change passed its simulation: one that failed counts nothing", async () => {
    const { asked, payerBudget } = budget(async () => "ok");
    const error = await refusal(
      relay(wire(await registering()), {
        payerBudget,
        rpc: {
          simulate: async () => ({
            err: { InstructionError: [1, { Custom: 6000 }] },
            logs: ["Program log: refused"],
          }),
          send: async () => {},
          confirm: async () => ({ err: null }),
        },
      })
    );
    expect(error.code).toBe("simulation_failed");
    expect(asked).toEqual([]);
  });
});

describe("one change per member at a time", () => {
  const OTHER_MEMBER = "7a2d8b0f-1c2e-4d66-8b62-708040c19b21";

  /** Waits until `condition` holds, a few milliseconds at a time. */
  async function until(condition: () => boolean) {
    for (let waited = 0; !condition(); waited++) {
      if (waited > 1_000) throw new Error("waited too long");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  /** The relay for two members, whose confirmations wait until a test gives them. */
  function twoMembers() {
    const waiting: Array<(value: { err: unknown }) => void> = [];
    const inFlight = createInFlight();
    const { deps, calls } = setup({
      memberWallet: async (memberId) =>
        memberId === MEMBER
          ? wallet
          : memberId === OTHER_MEMBER
            ? otherWallet
            : null,
      signAsMember: async (_memberId, owner, message) =>
        signBytes(
          (owner === wallet ? memberKeys : otherKeys).privateKey,
          message
        ),
      inFlight,
      rpc: {
        simulate: async (transaction) => {
          calls.simulated.push(transaction);
          return { err: null, logs: [] };
        },
        send: async (transaction) => {
          calls.sent += 1;
          calls.sentWires.push(transaction);
        },
        confirm: () => new Promise((resolve) => waiting.push(resolve)),
      },
    });
    return { deps, calls, waiting, inFlight };
  }

  test("a second change while the member's first is on its way: change_pending, 409, before anything is checked, simulated, signed or sent; other members aren't held up", async () => {
    const { deps, calls, waiting } = twoMembers();
    const relay = (memberId: string, transaction: string) =>
      relayPullKeyTransaction({ memberId, transaction }, deps);
    // Both approved against the same counter: only one of them can land.
    const first = relay(MEMBER, wire(await replacing()));
    await until(() => waiting.length === 1);
    const before = [calls.simulated.length, calls.sent];

    const error = await refusal(
      relay(MEMBER, wire([secp256r1(), await cancelRecovery()]))
    );
    expect([error.code, error.status]).toEqual(["change_pending", 409]);
    expect(error.message).toContain("on its way");
    expect([calls.simulated.length, calls.sent]).toEqual(before);
    // Even what isn't a transaction: nothing is looked at.
    expect((await refusal(relay(MEMBER, "not base64!"))).code).toBe(
      "change_pending"
    );

    // Another member's change goes through meanwhile.
    const theirs = relay(
      OTHER_MEMBER,
      wire([
        await replacementApproval({ owner: otherWallet }),
        secp256r1(),
        await startRecovery(otherWallet),
      ])
    );
    await until(() => waiting.length === 2);
    waiting[1]({ err: null });
    expect((await theirs).action).toBe("startPullKeyRecovery");

    // Once the first has ended, the member's next change goes through.
    waiting[0]({ err: null });
    expect((await first).action).toBe("startPullKeyRecovery");
    const next = relay(MEMBER, wire([secp256r1(), await cancelRecovery()]));
    await until(() => waiting.length === 3);
    waiting[2]({ err: null });
    expect((await next).action).toBe("cancelPullKeyRecovery");
  });

  test("the member's turn is given back however a change ends: refused, failed in simulation, not sent, not confirmed, refused on-chain, landed", async () => {
    const taken = new Set<string>();
    const inFlight = {
      begin: (id: string) => !taken.has(id) && !!taken.add(id),
      end: (id: string) => void taken.delete(id),
    };
    const transaction = wire(await replacing());
    const ok = {
      simulate: async () => ({ err: null, logs: [] }),
      send: async () => {},
      confirm: async () => ({ err: null }),
    };
    const endings: Array<[string, RelayDependencies["rpc"], string | null]> = [
      ["not a transaction", ok, "bad_transaction"],
      [
        transaction,
        { ...ok, simulate: async () => ({ err: "refused", logs: [] }) },
        "simulation_failed",
      ],
      [
        transaction,
        {
          ...ok,
          send: async () => {
            throw new Error("down");
          },
        },
        "send_failed",
      ],
      [
        transaction,
        {
          ...ok,
          confirm: async () => {
            throw new Error("late");
          },
        },
        "not_confirmed",
      ],
      [
        transaction,
        { ...ok, confirm: async () => ({ err: "refused" }) },
        "failed_on_chain",
      ],
      [transaction, ok, null],
    ];
    for (const [sent, rpc, code] of endings) {
      const { deps } = setup({ inFlight, rpc });
      const outcome: string = await relayPullKeyTransaction(
        { memberId: MEMBER, transaction: sent },
        deps
      ).then(
        (result) => result.action,
        (error: unknown) => (error as RelayError).code
      );
      expect(outcome).toBe(code ?? "startPullKeyRecovery");
      expect(taken.size).toBe(0);
    }
    // A request over the rate limit, or without a wallet, never took a turn.
    for (const deps of [
      setup({ inFlight, allow: () => false }).deps,
      setup({ inFlight, memberWallet: async () => null }).deps,
    ]) {
      await refusal(
        relayPullKeyTransaction({ memberId: MEMBER, transaction }, deps)
      );
      expect(taken.size).toBe(0);
    }
  });
});

describe("T12: a node that never answers (the second review's H-33)", () => {
  /** Each call's limit, shortened: the real ones are 10, 15 and 45 seconds. */
  const LIMITS = {
    blockhashTimeoutMs: 40,
    simulateTimeoutMs: 40,
    sendTimeoutMs: 40,
    statusTimeoutMs: 20,
    confirmTimeoutMs: 80,
    pollIntervalMs: 5,
  };
  let node: ReturnType<typeof silentNode> | undefined;
  afterEach(() => {
    node?.restore();
    node = undefined;
  });

  /** A removal relayed through the relays' own RPC on the silent node: what it ended as, how long it took, and whether the member's turn was given back. */
  async function relayed(answered: Record<string, unknown>) {
    const inFlight = createInFlight();
    const { deps } = setup({
      inFlight,
      rpc: createRelayRpc(SECRET_RPC_URL, LIMITS),
    });
    const transaction = wire(await replacing());
    node = silentNode(answered);
    const started = Date.now();
    const code = await relayPullKeyTransaction(
      { memberId: MEMBER, transaction },
      deps
    ).then(
      () => "relayed",
      (error: unknown) => (error as RelayError).code
    );
    return {
      code,
      took: Date.now() - started,
      asked: node.asked,
      freed: inFlight.begin(MEMBER),
    };
  }

  test("its simulation never answered: answered at the simulation's limit, nothing sent, and the member's turn is given back", async () => {
    const outcome = await relayed({});
    expect(outcome).toMatchObject({
      code: "simulation_unavailable",
      asked: ["simulateTransaction"],
      freed: true,
    });
    expect(outcome.took).toBeLessThan(1_000);
  });

  test("simulated, then nothing more: the send is given up at its limit, answered in time, and the member's turn is given back", async () => {
    const outcome = await relayed({ simulateTransaction: SIMULATION_PASSED });
    expect(outcome).toMatchObject({
      code: "send_failed",
      asked: ["simulateTransaction", "sendTransaction"],
      freed: true,
    });
    expect(outcome.took).toBeLessThan(1_000);
  });

  test("sent, then no status look answered: \"not confirmed\" at the confirmation's limit, and the member's turn is given back", async () => {
    const outcome = await relayed({
      simulateTransaction: SIMULATION_PASSED,
      sendTransaction: "1".repeat(88),
    });
    expect(outcome).toMatchObject({ code: "not_confirmed", freed: true });
    expect(outcome.asked.slice(0, 3)).toEqual([
      "simulateTransaction",
      "sendTransaction",
      "getSignatureStatuses",
    ]);
    expect(outcome.took).toBeLessThan(1_000);
  });
});

describe("a first passkey only after the sign-up", () => {
  /** The relay's surroundings, noting what was signed and asked. */
  function watched(isSetUp: RelayDependencies["isSetUp"]) {
    const noted = {
      signedByPayer: 0,
      signedAsMember: 0,
      asked: [] as string[],
    };
    const { deps, calls } = setup({
      benchPayer: {
        address: payer.address,
        sign: (message) => {
          noted.signedByPayer += 1;
          return payer.sign(message);
        },
      },
      signAsMember: async (_memberId, _wallet, message) => {
        noted.signedAsMember += 1;
        return signBytes(memberKeys.privateKey, message);
      },
      isSetUp:
        isSetUp &&
        (async (memberId) => {
          noted.asked.push(memberId);
          return isSetUp(memberId);
        }),
    });
    return { deps, calls, noted };
  }

  test("a member who isn't set up: not_set_up, before anything is signed, simulated or sent", async () => {
    const { deps, calls, noted } = watched(async () => false);
    const error = await refusal(
      relayPullKeyTransaction(
        {
          memberId: MEMBER,
          transaction: wire(await registering()),
        },
        deps
      )
    );
    expect([error.code, error.status, error.message]).toEqual([
      "not_set_up",
      403,
      "Finish signing up first",
    ]);
    expect(noted.asked).toEqual([MEMBER]);
    expect([noted.signedByPayer, noted.signedAsMember]).toEqual([0, 0]);
    expect([calls.simulated.length, calls.sent, calls.confirmed]).toEqual([
      0, 0, 0,
    ]);
  });

  test("a member who is set up: relayed as before", async () => {
    const { deps, calls, noted } = watched(async () => true);
    const result = await relayPullKeyTransaction(
      { memberId: MEMBER, transaction: wire(await registering()) },
      deps
    );
    expect(result.action).toBe("registerPullKey");
    expect(noted.asked).toEqual([MEMBER]);
    expect([calls.sent, calls.confirmed]).toEqual([1, 1]);
  });

  test("the other two changes ask nothing of the sign-up: they protect a pull", async () => {
    const changes: Array<() => Promise<Instruction[]>> = [
      () => replacing(),
      async () => [secp256r1(), await cancelRecovery()],
    ];
    for (const build of changes) {
      const { deps, calls, noted } = watched(async () => false);
      await relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(await build()) },
        deps
      );
      expect(noted.asked).toEqual([]);
      expect(calls.sent).toBe(1);
    }
  });

  test("asked only once the change is known: a transaction that isn't one is refused for that", async () => {
    const { deps, noted } = watched(async () => false);
    const error = await refusal(
      relayPullKeyTransaction(
        {
          memberId: MEMBER,
          transaction: wire([await register()]),
        },
        deps
      )
    );
    expect(error.code).toBe("bad_transaction");
    expect(noted.asked).toEqual([]);
  });

  test("without the check (a dev member) nothing is asked", async () => {
    const { deps, calls } = watched(undefined);
    expect(deps.isSetUp).toBeUndefined();
    await relayPullKeyTransaction(
      { memberId: MEMBER, transaction: wire(await registering()) },
      deps
    );
    expect(calls.sent).toBe(1);
  });

  test("a database that can't be read is no refusal: its error passes on, and nothing is signed or sent", async () => {
    const { deps, calls, noted } = watched(async () => {
      throw new Error("the database is down");
    });
    const error = await relayPullKeyTransaction(
      { memberId: MEMBER, transaction: wire(await registering()) },
      deps
    ).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RelayError);
    expect([noted.signedByPayer, calls.simulated.length, calls.sent]).toEqual([
      0, 0, 0,
    ]);
  });
});

// ---- Bench's approval of a first key or a replacement ---------------------------------

describe("Bench's approval of a first key or a replacement", () => {
  /** The relay's surroundings, noting whether Bench's payer signed and what was asked of the approval's key and clock. */
  function noting(overrides: Partial<RelayDependencies> = {}) {
    const noted = { signedByPayer: 0, askedKey: 0, askedClock: 0 };
    const { deps, calls } = setup({
      benchPayer: {
        address: payer.address,
        sign: (message) => {
          noted.signedByPayer += 1;
          return payer.sign(message);
        },
      },
      approvalSigner: async () => {
        noted.askedKey += 1;
        return approvalKey.address;
      },
      chainTime: async () => {
        noted.askedClock += 1;
        return CHAIN_NOW;
      },
      ...overrides,
    });
    return { deps, calls, noted };
  }
  /** Refused with `code` and a message like `message`, before Bench's payer signed or anything was simulated or sent. */
  async function refusedUnsent(
    instructions: Instruction[],
    code: RelayErrorCode,
    message: RegExp,
    overrides: Partial<RelayDependencies> = {}
  ) {
    const { deps, calls, noted } = noting(overrides);
    const error = await refusal(
      relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(instructions) },
        deps
      )
    );
    expect({ code: error.code, message: error.message }).toEqual({
      code,
      message: expect.stringMatching(message),
    });
    expect([noted.signedByPayer, calls.simulated.length, calls.sent]).toEqual([
      0, 0, 0,
    ]);
    return error;
  }

  test("goes first, directly before the key's proof: the transaction is [Ed25519, secp256r1, the Bench instruction]", async () => {
    const { deps, calls } = setup();
    await relayPullKeyTransaction(
      { memberId: MEMBER, transaction: wire(await registering()) },
      deps
    );
    const relayed = decode(calls.sentWires[0]);
    expect(relayed.messageBytes).toEqual(
      decode(wire(await registering())).messageBytes
    );
  });

  test("none: missing_approval, for the first key and for a replacement", async () => {
    await refusedUnsent(
      [secp256r1(), await register()],
      "missing_approval",
      /registerPullKey needs Bench's approval of the passkey/
    );
    await refusedUnsent(
      [secp256r1(), await startRecovery()],
      "missing_approval",
      /startPullKeyRecovery needs Bench's approval/
    );
  });

  test("anywhere but first, twice, or with accounts: bad_transaction", async () => {
    const approval = await benchApproval();
    const withAccounts: Instruction = {
      ...approval,
      accounts: [{ address: otherWallet, role: AccountRole.READONLY }],
    };
    for (const [instructions, message] of [
      [
        [secp256r1(), approval, await register()],
        /must end with exactly one Bench instruction/,
      ],
      [
        [approval, await benchApproval(), secp256r1(), await register()],
        /takes exactly one approval of Bench's/,
      ],
      [
        [withAccounts, secp256r1(), await register()],
        /approval check has accounts/,
      ],
    ] as const)
      await refusedUnsent([...instructions], "bad_transaction", message);
  });

  test("on the change a registered key approves, a cancel: bad_transaction, it takes none", async () => {
    const approval = await benchApproval();
    for (const instructions of [
      [approval, secp256r1(), await cancelRecovery()],
    ])
      await refusedUnsent(
        instructions,
        "bad_transaction",
        /takes no approval of Bench's/
      );
  });

  test("not Bench's for this program, this wallet, this key and this step: bad_approval", async () => {
    const otherKey = passkey(6);
    const deposit = approvalInstruction(
      await signApproval(
        {
          wallet,
          mint: otherWallet,
          expiresAt: CHAIN_NOW + 240n,
          seal: new Uint8Array(32).fill(5),
        },
        approvalKey
      )
    );
    const cases: Array<[Instruction[], RegExp]> = [
      [
        [await benchApproval({ step: KeyApprovalStep.Replacement })],
        /another step/,
      ],
      [[await benchApproval({ owner: otherWallet })], /another wallet/],
      [[await benchApproval({ key: otherKey })], /another passkey/],
      [[await benchApproval({ programId: otherWallet })], /another program/],
      [[deposit], /isn't Bench's approval of a key/],
      [[await benchApproval({}, notTheApprovalKey)], /approval key/],
    ];
    for (const [[approval], message] of cases)
      await refusedUnsent(
        [approval, secp256r1(), await register()],
        "bad_approval",
        message
      );
    // A replacement's approval names its own step and key.
    await refusedUnsent(
      [await benchApproval(), secp256r1(), await startRecovery()],
      "bad_approval",
      /another passkey|another step/
    );
    await refusedUnsent(
      [
        await replacementApproval({ step: KeyApprovalStep.FirstKey }),
        secp256r1(),
        await startRecovery(),
      ],
      "bad_approval",
      /another step/
    );
  });

  test("a check that isn't one signature of its own, or whose signature doesn't verify: bad_approval", async () => {
    const good = Uint8Array.from((await benchApproval()).data!);
    const edited = (edit: (data: Uint8Array, view: DataView) => void) => {
      const data = Uint8Array.from(good);
      edit(data, new DataView(data.buffer));
      return { programAddress: ED25519_PROGRAM_ADDRESS, data } as Instruction;
    };
    for (const check of [
      edited((d) => (d[0] = 2)),
      edited((_, v) => v.setUint16(14, 0, true)),
      edited((_, v) => v.setUint16(12, 127, true)),
    ])
      await refusedUnsent(
        [check, secp256r1(), await register()],
        "bad_approval",
        /one signature of its own/
      );
    // One byte of the signature changed: the terms still read right.
    await refusedUnsent(
      [edited((d) => (d[48] ^= 1)), secp256r1(), await register()],
      "bad_approval",
      /signature is invalid/
    );
  });

  test("its time: current by the chain's clock, and at most 300 seconds ahead of it; one that ran out is approval_expired", async () => {
    await refusedUnsent(
      [
        await benchApproval({ expiresAt: CHAIN_NOW - 1n }),
        secp256r1(),
        await register(),
      ],
      "approval_expired",
      /has expired; ask for a new one/
    );
    await refusedUnsent(
      [
        await benchApproval({ expiresAt: CHAIN_NOW + 301n }),
        secp256r1(),
        await register(),
      ],
      "bad_approval",
      /valid for too long/
    );
    // The window's edges pass: current PASSKEY_EXPIRY_MARGIN past the
    // chain's clock (H-15), and at most 300 seconds ahead of it.
    for (const expiresAt of [
      CHAIN_NOW + PASSKEY_EXPIRY_MARGIN,
      CHAIN_NOW + 300n,
    ]) {
      const { deps, calls } = setup();
      await relayPullKeyTransaction(
        {
          memberId: MEMBER,
          transaction: wire([
            await benchApproval({ expiresAt }),
            secp256r1(),
            await register(),
          ]),
        },
        deps
      );
      expect(calls.sent).toBe(1);
    }
  });

  test("Bench's approval key or the chain's clock unreadable: approval_unavailable, and nothing signed or sent", async () => {
    const broken = async () => {
      throw new Error(`no answer from ${SECRET}`);
    };
    for (const overrides of [
      { approvalSigner: broken },
      { chainTime: broken },
    ]) {
      const error = await refusedUnsent(
        await registering(),
        "approval_unavailable",
        /nothing was sent/,
        overrides
      );
      expect(error.status).toBe(503);
      expect(error.message).not.toContain(SECRET);
    }
  });

  test("a cancel never asks for the approval key; the chain's clock holds its passkey approval (H-15)", async () => {
    for (const instructions of [[secp256r1(), await cancelRecovery()]]) {
      const { deps, calls, noted } = noting({
        approvalSigner: async () => {
          throw new Error("asked for the approval key");
        },
      });
      await relayPullKeyTransaction(
        { memberId: MEMBER, transaction: wire(instructions) },
        deps
      );
      expect(calls.sent).toBe(1);
      expect([noted.askedKey, noted.askedClock]).toEqual([0, 1]);
    }
  });

  test("H-35: Bench's approval also lasts at most 300 seconds by this server's clock; a chain clock that runs behind it still works", async () => {
    // A hostile RPC answers the chain's clock two hours ahead, and the
    // approval was made by it: valid for two hours by this server's clock.
    const ahead = CHAIN_NOW + 7_200n;
    await refusedUnsent(
      [
        await benchApproval({ expiresAt: ahead + 240n }),
        secp256r1(),
        // The new key's proof made by that clock too.
        await getRegisterPullKeyInstructionAsync({
          payer: createNoopSigner(payer.address),
          owner: createNoopSigner(wallet),
          key: passkey(2),
          proof: { ...approval, expiresAt: ahead + 240n },
        }),
      ],
      "bad_approval",
      /valid for too long by Bench's clock/,
      { chainTime: async () => ahead }
    );
    // An honest chain clock 30 seconds behind this server's: the approval
    // made by the earlier of the two clocks goes through.
    const { deps, calls } = setup({
      chainTime: async () => CHAIN_NOW - 30n,
      serverTime: () => CHAIN_NOW,
    });
    await relayPullKeyTransaction(
      {
        memberId: MEMBER,
        transaction: wire([
          await benchApproval({ expiresAt: CHAIN_NOW - 30n + 240n }),
          secp256r1(),
          await register(),
        ]),
      },
      deps
    );
    expect(calls.sent).toBe(1);
  });

  test("H-15: a passkey approval or a new key's proof that runs out within the margin is refused before anything is signed or sent; Bench's approval too", async () => {
    // The member's approvals expire 10 seconds after the chain's clock:
    // they would pass the simulation and fail on-chain at Bench's fee.
    const soon = { ...approval, expiresAt: CHAIN_NOW + 10n };
    const owner = createNoopSigner(wallet);
    const [pullKeys] = await findPullKeysPda({ owner: wallet });
    for (const instructions of [
      // A replacement's proof.
      [
        await replacementApproval(),
        secp256r1(),
        await getStartPullKeyRecoveryInstructionAsync({
          owner,
          newKey: passkey(4),
          proof: soon,
        }),
      ],
      // A cancel's approval by the registered key.
      [
        secp256r1(),
        await getCancelPullKeyRecoveryInstructionAsync({
          pullKeys,
          approval: soon,
        }),
      ],
    ])
      await refusedUnsent(
        instructions,
        "passkey_approval_expired",
        /runs out too soon/
      );
    await refusedUnsent(
      [
        await benchApproval({
          expiresAt: CHAIN_NOW + PASSKEY_EXPIRY_MARGIN - 1n,
        }),
        secp256r1(),
        await register(),
      ],
      "approval_expired",
      /has expired/
    );
    expect(PASSKEY_EXPIRY_MARGIN).toBe(30n);
  });

  test("checked before the sign-up is asked about and before the member's signature", async () => {
    const asked: string[] = [];
    const { deps } = noting({
      isSetUp: async (memberId) => {
        asked.push(memberId);
        return true;
      },
      signAsMember: async (_memberId, _wallet, message) => {
        asked.push("signature");
        return signBytes(memberKeys.privateKey, message);
      },
    });
    await refusal(
      relayPullKeyTransaction(
        {
          memberId: MEMBER,
          transaction: wire([
            await benchApproval({ key: passkey(6) }),
            secp256r1(),
            await register(),
          ]),
        },
        deps
      )
    );
    expect(asked).toEqual([]);
  });

  test("an approval of another wallet's change: the accounts say so first, wrong_wallet", async () => {
    for (const instructions of [
      await registering(otherWallet),
      await replacing(otherWallet),
    ])
      expect((await refusal(relay(wire(instructions)))).code).toBe(
        "wrong_wallet"
      );
  });
});

// ---- after the answer: a change that may still land ------------------------------------

describe("following a change the relay handed on", () => {
  const SIGNATURE = getBase58Decoder().decode(
    new Uint8Array(64).fill(7)
  ) as Signature;
  const CHANGE = { signature: SIGNATURE, blockhash: LIFETIME.blockhash };
  const START = 1_762_950_000_000;

  type Status = { confirmed: boolean; err: unknown } | null;
  /** One request the watch made: what, when, and the time it was given. */
  type Asked = {
    what: "status" | "history" | "blockhash";
    at: number;
    timeoutMs: number | undefined;
  };

  /**
   * A clock that moves only when the watch sleeps or a request takes time,
   * and an RPC that answers each request with `answer`: a value, a failure
   * ("fails"), or no answer within the request's time ("hangs", which takes
   * all of it: the time it was given, and never more than the relay RPC's
   * own limit of a look).
   */
  function chain(
    answer: (asked: Asked, n: number) => Status | boolean | "fails" | "hangs"
  ) {
    const clock = { time: START };
    const asked: Asked[] = [];
    const slept: number[] = [];
    const respond = async (request: Asked) => {
      asked.push(request);
      const reply = answer(request, asked.length);
      if (reply === "hangs") {
        clock.time += Math.min(
          RELAY_STATUS_TIMEOUT_MS,
          request.timeoutMs ?? RELAY_STATUS_TIMEOUT_MS
        );
        throw new Error(`no answer from ${SECRET}`);
      }
      if (reply === "fails") throw new Error(`refused by ${SECRET}`);
      // Every answer takes a moment.
      clock.time += 100;
      return reply;
    };
    const rpc: RelayStatusRpc = {
      signatureStatus: async (signature, options) => {
        expect(signature).toBe(SIGNATURE);
        return (await respond({
          what: options?.searchHistory ? "history" : "status",
          at: clock.time,
          timeoutMs: options?.timeoutMs,
        })) as Status;
      },
      blockhashValid: async (blockhash, options) => {
        expect(blockhash).toBe(LIFETIME.blockhash);
        return (await respond({
          what: "blockhash",
          at: clock.time,
          timeoutMs: options?.timeoutMs,
        })) as boolean;
      },
    };
    const follow = () =>
      followSentChange(CHANGE, rpc, {
        now: () => clock.time,
        sleep: async (ms) => {
          slept.push(ms);
          clock.time += ms;
        },
      });
    return { follow, asked, slept, clock };
  }

  /** Every request had a time limit, and none reached past the two minutes. */
  function withinTheLimit(asked: Asked[]) {
    for (const request of asked) {
      expect(request.timeoutMs).toBeGreaterThan(0);
      expect(request.at + request.timeoutMs!).toBeLessThanOrEqual(
        START + FOLLOW_LIMIT_MS
      );
    }
  }

  const confirmed = (err: unknown = null): Status => ({ confirmed: true, err });
  const processed: Status = { confirmed: false, err: null };

  test("about two minutes in all, a look every 5 seconds, and 2.5 seconds before the last", () => {
    expect(FOLLOW_LIMIT_MS).toBe(120_000);
    expect(FOLLOW_POLL_INTERVAL_MS).toBe(5_000);
    expect(FOLLOW_EXPIRY_GRACE_MS).toBe(2_500);
  });

  test("confirmed at the first look: landed, and nothing more is asked", async () => {
    const c = chain(() => confirmed());
    expect(await c.follow()).toBe("landed");
    expect(c.asked.map((request) => request.what)).toEqual(["status"]);
    expect(c.slept).toEqual([]);
    withinTheLimit(c.asked);
  });

  test("not seen, then processed, then confirmed: landed, a round every 5 seconds until then", async () => {
    const c = chain(({ what }, n) =>
      what === "blockhash"
        ? true
        : n === 1
          ? null
          : n === 3
            ? processed
            : confirmed()
    );
    expect(await c.follow()).toBe("landed");
    expect(c.asked.map((request) => request.what)).toEqual([
      "status",
      "blockhash",
      "status",
      "blockhash",
      "status",
    ]);
    expect(c.slept).toEqual([5_000, 5_000]);
    withinTheLimit(c.asked);
  });

  test("confirmed with the program's refusal: failed_on_chain", async () => {
    const c = chain(({ what }, n) =>
      what === "blockhash" ? true : n === 1 ? null : confirmed({ Custom: 6000 })
    );
    expect(await c.follow()).toBe("failed_on_chain");
  });

  test("the blockhash ran out: one last look 2.5 seconds later, in the node's history too, says whether it landed", async () => {
    for (const [last, outcome] of [
      [confirmed(), "landed"],
      [
        confirmed({ InstructionError: [1, { Custom: 6036 }] }),
        "failed_on_chain",
      ],
      [null, "expired"],
      // Seen, but not confirmed: on a fork that may not live.
      [processed, "unknown"],
      ["fails", "unknown"],
      ["hangs", "unknown"],
    ] as const) {
      const c = chain(({ what }) =>
        what === "blockhash" ? false : what === "history" ? last : null
      );
      expect({ last, outcome: await c.follow() }).toEqual({ last, outcome });
      expect(c.asked.map((request) => request.what)).toEqual([
        "status",
        "blockhash",
        "history",
      ]);
      expect(c.slept).toEqual([FOLLOW_EXPIRY_GRACE_MS]);
      const [, valid, final] = c.asked;
      expect(final.at - valid.at).toBeGreaterThanOrEqual(
        FOLLOW_EXPIRY_GRACE_MS
      );
      withinTheLimit(c.asked);
    }
  });

  test("a look that fails or gets no answer says nothing: the looks go on, and a later one finds it", async () => {
    const c = chain(({ what }, n) => {
      if (n <= 4) return n % 2 ? "hangs" : "fails";
      return what === "blockhash" ? true : confirmed();
    });
    expect(await c.follow()).toBe("landed");
    // A blockhash look that failed is no "no longer valid".
    expect(c.asked.map((request) => request.what)).toEqual([
      "status",
      "blockhash",
      "status",
      "blockhash",
      "status",
    ]);
    withinTheLimit(c.asked);
  });

  test("an RPC that never answers: given up at two minutes, and no request reaches past them", async () => {
    for (const reply of ["hangs", "fails"] as const) {
      const c = chain(() => reply);
      expect(await c.follow()).toBe("unknown");
      expect(c.clock.time - START).toBeLessThanOrEqual(FOLLOW_LIMIT_MS);
      // It kept looking until then, but not without end.
      expect(c.asked.length).toBeGreaterThan(2);
      expect(c.asked.length).toBeLessThanOrEqual(
        2 * (FOLLOW_LIMIT_MS / FOLLOW_POLL_INTERVAL_MS + 1)
      );
      withinTheLimit(c.asked);
    }
  });

  test("a change that stays unconfirmed with a blockhash that stays valid: given up at two minutes", async () => {
    const c = chain(({ what }) => (what === "blockhash" ? true : processed));
    expect(await c.follow()).toBe("unknown");
    expect(c.clock.time - START).toBeLessThanOrEqual(FOLLOW_LIMIT_MS);
    // A round every 5 seconds: about 24 of them.
    const rounds = c.asked.filter((request) => request.what === "status");
    expect(rounds.length).toBeGreaterThanOrEqual(20);
    expect(rounds.length).toBeLessThanOrEqual(25);
    expect(c.asked.some((request) => request.what === "history")).toBe(false);
    withinTheLimit(c.asked);
  });

  test("the blockhash running out close to the two minutes: the last look gets only the time that is left, and isn't made when none is", async () => {
    // Each round takes 5.2 seconds here: two answers of 0.1 seconds, and the
    // pause. Valid until 114 seconds in: it runs out in the round at 114.4.
    const early = chain(({ what, at }) =>
      what === "blockhash" ? at < START + 114_000 : null
    );
    expect(await early.follow()).toBe("expired");
    const last = early.asked[early.asked.length - 1];
    expect(last.what).toBe("history");
    expect(last.timeoutMs).toBeLessThan(RELAY_STATUS_TIMEOUT_MS);
    withinTheLimit(early.asked);

    // Valid until 119 seconds in: it runs out in the very last round, with
    // less time left than the pause before the last look.
    const late = chain(({ what, at }) =>
      what === "blockhash" ? at < START + 119_000 : null
    );
    expect(await late.follow()).toBe("unknown");
    expect(late.asked.some((request) => request.what === "history")).toBe(
      false
    );
    expect(late.clock.time - START).toBeLessThanOrEqual(FOLLOW_LIMIT_MS);
    withinTheLimit(late.asked);
  });

  test("an RPC whose calls throw at once: nothing is thrown", async () => {
    const rpc = {
      signatureStatus: () => {
        throw new Error(`thrown at once by ${SECRET}`);
      },
      blockhashValid: () => {
        throw new Error(`thrown at once by ${SECRET}`);
      },
    } as unknown as RelayStatusRpc;
    let time = START;
    expect(
      await followSentChange(CHANGE, rpc, {
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
      })
    ).toBe("unknown");
  });
});
