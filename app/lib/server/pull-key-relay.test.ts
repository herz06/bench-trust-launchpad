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
  findGlobalPda,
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
import { RELAY_STATUS_TIMEOUT_MS } from "./relay-rpc";
import {
  encodeSignaturesFirst,
  encodeV1,
  parseV1,
  resign,
  type V1,
} from "../testing/v1-wire";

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
  const calls = {
    simulated: [] as string[],
    sent: 0,
    sentWires: [] as string[],
    confirmed: 0,
  };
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
    const atTheCaps = wire([secp256r1(), await register()], payer.address, {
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
      wire([secp256r1(), await remove()]),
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
      wire([secp256r1(), await remove()]),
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
        await signedBy(wire([secp256r1(), await remove()]), wallet, memberKeys)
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
        wire([secp256r1(), await remove()]),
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
        wire([secp256r1(1), secp256r1(1, count), await add()]),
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
        { memberId: MEMBER, transaction: wire([secp256r1(), await remove()]) },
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
      const transaction = wire([secp256r1(), await startRecovery()]);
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
      simulation_failed: 422,
      simulation_unavailable: 503,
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
            transaction: wire([secp256r1(), await remove()]),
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
        { memberId: MEMBER, transaction: wire([secp256r1(), await remove()]) },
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
        { memberId: MEMBER, transaction: wire([secp256r1(), await remove()]) },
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
    const first = relay(MEMBER, wire([secp256r1(), await remove()]));
    await until(() => waiting.length === 1);
    const before = [calls.simulated.length, calls.sent];

    const error = await refusal(
      relay(MEMBER, wire([secp256r1(1), secp256r1(2), await add()]))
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
      wire([secp256r1(), await remove(otherWallet)])
    );
    await until(() => waiting.length === 2);
    waiting[1]({ err: null });
    expect((await theirs).action).toBe("removePullKey");

    // Once the first has ended, the member's next change goes through.
    waiting[0]({ err: null });
    expect((await first).action).toBe("removePullKey");
    const next = relay(MEMBER, wire([secp256r1(1), secp256r1(2), await add()]));
    await until(() => waiting.length === 3);
    waiting[2]({ err: null });
    expect((await next).action).toBe("addPullKey");
  });

  test("the member's turn is given back however a change ends: refused, failed in simulation, not sent, not confirmed, refused on-chain, landed", async () => {
    const taken = new Set<string>();
    const inFlight = {
      begin: (id: string) => !taken.has(id) && !!taken.add(id),
      end: (id: string) => void taken.delete(id),
    };
    const transaction = wire([secp256r1(), await remove()]);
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
      expect(outcome).toBe(code ?? "removePullKey");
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
          transaction: wire([secp256r1(), await register()]),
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
      { memberId: MEMBER, transaction: wire([secp256r1(), await register()]) },
      deps
    );
    expect(result.action).toBe("registerPullKey");
    expect(noted.asked).toEqual([MEMBER]);
    expect([calls.sent, calls.confirmed]).toEqual([1, 1]);
  });

  test("the other four changes ask nothing of the sign-up: they protect a pull", async () => {
    const changes: Array<() => Promise<Instruction[]>> = [
      async () => [secp256r1(1), secp256r1(2), await add()],
      async () => [secp256r1(), await remove()],
      async () => [secp256r1(), await startRecovery()],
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
      { memberId: MEMBER, transaction: wire([secp256r1(), await register()]) },
      deps
    );
    expect(calls.sent).toBe(1);
  });

  test("a database that can't be read is no refusal: its error passes on, and nothing is signed or sent", async () => {
    const { deps, calls, noted } = watched(async () => {
      throw new Error("the database is down");
    });
    const error = await relayPullKeyTransaction(
      { memberId: MEMBER, transaction: wire([secp256r1(), await register()]) },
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
