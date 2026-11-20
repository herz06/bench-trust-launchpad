import "./test-env";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  getAddPullKeyInstruction,
  getCancelPullKeyRecoveryInstruction,
  getRegisterPullKeyInstruction,
  getRemovePullKeyInstruction,
  getStartPullKeyRecoveryInstruction,
  type ClientDataArgs,
} from "@/app/generated/bench";
import { propertyOptions } from "../property-testing";
import {
  anchorDiscriminator,
  createSurvey,
  describeOutcome,
  judge,
  outcomeOf,
  PROPERTY_TIMEOUT_MS,
  recordingSigner,
  sentAsSigned,
  signedBy,
  SURVEY,
  testKey,
} from "../testing/relay-harness";
import {
  applyChange,
  CHANGE_CASES,
  changeArbitrary,
  describeChange,
  ED25519_PROGRAM,
  SECP256R1_PROGRAM,
  type Change,
  type ChangeContext,
} from "../testing/relay-mutations";
import {
  addressAt,
  addressesOf,
  encodeV1,
  isSigner,
  isWritable,
  KNOWN_CONFIG_BITS,
  parseV1,
  resign,
  resignLoosely,
  sameBytes,
  wellFormed,
  type TestKey,
} from "../testing/v1-wire";
import {
  RelayError,
  relayPullKeyTransaction,
  type RelayDependencies,
} from "./pull-key-relay";

/**
 * The pull-key relay against an independent statement of what it allows
 * (docs/connections-and-approvals.md, Wallet authority; the relay's own
 * comments). A signed-in member builds one of the five pull-key changes as
 * their browser does, changes it in any way the catalogue knows, signs it
 * again with their own wallet (or not), and sends it. Bench's payer must sign
 * and the RPC see exactly what the statement allows; everything else is
 * refused with a 4xx and one of the relay's codes, before anything is signed.
 */

// ---------------------------------------------------------------- the statement

const MAX_SIZE = 4096;
const CU_CAP = 200_000;
const LOADED_CAP = 2 * 1024 * 1024;
/** The cap the relays had until 2026-11-13: still a value worth trying. */
const PRIORITY_CAP = 20_000n;
const SYSVAR_INSTRUCTIONS = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const SYSTEM = address("11111111111111111111111111111111");

type Kind = "register" | "add" | "remove" | "start" | "cancel";

/** Each change: Anchor's name, its passkey checks, whether the wallet signs, its accounts. */
const KINDS: Record<
  Kind,
  {
    name: string;
    passkeys: number;
    walletSigns: boolean;
    /** The data after the discriminator: a key (33) and passkey approvals. */
    key: boolean;
    approvals: number;
    accounts: (c: Expected) => Address[];
  }
> = {
  register: {
    name: "register_pull_key",
    passkeys: 1,
    walletSigns: true,
    key: true,
    approvals: 1,
    accounts: (c) => [
      c.payer,
      c.wallet,
      c.global,
      c.pullKeys,
      SYSVAR_INSTRUCTIONS,
      SYSTEM,
    ],
  },
  add: {
    name: "add_pull_key",
    passkeys: 2,
    walletSigns: true,
    key: true,
    approvals: 2,
    accounts: (c) => [c.wallet, c.global, c.pullKeys, SYSVAR_INSTRUCTIONS],
  },
  remove: {
    name: "remove_pull_key",
    passkeys: 1,
    walletSigns: true,
    key: true,
    approvals: 1,
    accounts: (c) => [c.wallet, c.global, c.pullKeys, SYSVAR_INSTRUCTIONS],
  },
  start: {
    name: "start_pull_key_recovery",
    passkeys: 1,
    walletSigns: true,
    key: true,
    approvals: 1,
    accounts: (c) => [c.wallet, c.global, c.pullKeys, SYSVAR_INSTRUCTIONS],
  },
  cancel: {
    name: "cancel_pull_key_recovery",
    passkeys: 1,
    walletSigns: false,
    key: false,
    approvals: 1,
    accounts: (c) => [c.global, c.pullKeys, SYSVAR_INSTRUCTIONS],
  },
};

type Expected = {
  payer: Address;
  wallet: Address;
  global: Address;
  pullKeys: Address;
};

/**
 * A passkey approval in Borsh: expires_at (i64), then the client data's
 * format (0 standard, 1 Chrome's, 2 raw with a u32 length). The end, or -1.
 */
function readApproval(data: Uint8Array, at: number): number {
  if (data.length < at + 9) return -1;
  const tag = data[at + 8];
  if (tag === 0 || tag === 1) return at + 9;
  if (tag !== 2 || data.length < at + 13) return -1;
  const length = new DataView(data.buffer, data.byteOffset).getUint32(
    at + 9,
    true
  );
  return at + 13 + length <= data.length ? at + 13 + length : -1;
}

/** Which change the data is, read in full with nothing left over; null for anything else. */
function kindOfData(data: Uint8Array): Kind | null {
  for (const [kind, shape] of Object.entries(KINDS) as Array<
    [Kind, (typeof KINDS)[Kind]]
  >) {
    if (!sameBytes(data.subarray(0, 8), anchorDiscriminator(shape.name)))
      continue;
    let at = 8 + (shape.key ? 33 : 0);
    for (let i = 0; i < shape.approvals && at >= 0; i++)
      at = readApproval(data, at);
    return at === data.length ? kind : null;
  }
  return null;
}

type Verdict = { allowed: boolean; why: string };
const no = (why: string): Verdict => ({ allowed: false, why });

/**
 * What the relay may sign, from the docs and its comments: a version 1
 * transaction a cluster can take, paid by Bench's payer, its budget set and
 * within the caps and nothing else in its config; the passkey checks (each a
 * secp256r1 check of exactly one signature, without accounts), then exactly
 * one of the five pull-key instructions of Bench's program for the member's
 * own wallet, read in full, with as many passkey checks as it needs and
 * exactly its accounts; no other account; signers exactly Bench's payer and,
 * but for a cancel, the wallet; nothing writable but the payer and the
 * member's pull keys; and the wallet's signature valid.
 */
async function allowed(
  wire: Uint8Array,
  c: Expected,
  setUp = true
): Promise<Verdict> {
  if (wire.length > MAX_SIZE) return no("too large");
  const parsed = parseV1(wire);
  if (!parsed.ok) return no(parsed.why);
  const tx = parsed.tx;
  const badShape = wellFormed(tx);
  if (badShape) return no(badShape);
  if (tx.configMask & ~KNOWN_CONFIG_BITS) return no("unknown config bits");
  const { computeUnitLimit, loadedAccountsDataSizeLimit, priorityFee } =
    tx.config;
  if (!computeUnitLimit || computeUnitLimit > CU_CAP)
    return no("compute unit limit");
  if (!loadedAccountsDataSizeLimit || loadedAccountsDataSizeLimit > LOADED_CAP)
    return no("loaded accounts data size limit");
  if (priorityFee !== undefined) return no("priority fee");
  if (tx.config.heapSize !== undefined) return no("heap");
  const accounts = addressesOf(tx);
  if (accounts[0] !== c.payer) return no("fee payer");

  const programOf = (i: number) => accounts[tx.instructions[i].program];
  let checks = 0;
  while (
    checks < tx.instructions.length &&
    programOf(checks) === SECP256R1_PROGRAM
  ) {
    const check = tx.instructions[checks];
    if (check.accounts.length) return no("a passkey check with accounts");
    if (check.data[0] !== 1) return no("a passkey check of other than one");
    checks += 1;
  }
  if (checks !== tx.instructions.length - 1) return no("instructions");
  const bench = tx.instructions[checks];
  if (programOf(checks) !== BENCH_PROGRAM_ADDRESS) return no("program");
  const kind = kindOfData(bench.data);
  if (!kind) return no("instruction data");
  const shape = KINDS[kind];
  if (checks !== shape.passkeys) return no("passkey checks");
  if (kind === "register" && !setUp)
    return no("a first passkey before the sign-up");
  const want = shape.accounts(c);
  const named = bench.accounts.map((index) => accounts[index]);
  if (
    named.length !== want.length ||
    named.some((account, i) => account !== want[i])
  )
    return no("instruction accounts");
  const allowedAccounts = new Set<Address>([
    ...want,
    c.payer,
    BENCH_PROGRAM_ADDRESS,
    SECP256R1_PROGRAM as Address,
  ]);
  if (accounts.some((account) => !allowedAccounts.has(account)))
    return no("an account it doesn't use");
  const signers = accounts.filter((_, i) => isSigner(tx, i));
  const wantSigners = shape.walletSigns ? [c.payer, c.wallet] : [c.payer];
  if (
    signers.length !== wantSigners.length ||
    wantSigners.some((signer) => !signers.includes(signer))
  )
    return no("signers");
  if (
    accounts.some(
      (account, i) =>
        isWritable(tx, i) && account !== c.payer && account !== c.pullKeys
    )
  )
    return no("writable");
  if (shape.walletSigns) {
    const slot = accounts.indexOf(c.wallet);
    if (
      !(await signedBy(
        c.wallet,
        tx.signatures[slot],
        wire.subarray(0, parsed.messageLength)
      ))
    )
      return no("the wallet's signature");
  }
  return { allowed: true, why: kind };
}

// ---------------------------------------------------------------- the member, Bench and the relay

const MEMBER = "6f1c7a9e-0b1d-4c55-9a51-6f7f3f0b8a10";

let payerKey: TestKey;
let member: TestKey;
let other: TestKey;
let expected: Expected;
let otherPullKeys: Address;
let context: ChangeContext;

beforeAll(async () => {
  payerKey = await testKey(1);
  member = await testKey(2);
  other = await testKey(3);
  const [global] = await findGlobalPda();
  const [pullKeys] = await findPullKeysPda({ owner: member.address });
  [otherPullKeys] = await findPullKeysPda({ owner: other.address });
  expected = {
    payer: payerKey.address,
    wallet: member.address,
    global,
    pullKeys,
  };
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
    address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"),
    (await testKey(9)).address,
  ];
  context = {
    payer: payerKey.address,
    member: member.address,
    caps: {
      computeUnitLimit: CU_CAP,
      loadedAccountsDataSizeLimit: LOADED_CAP,
      priorityFee: Number(PRIORITY_CAP),
      heapSize: 256 * 1024,
    },
    pool: {
      addresses: [
        payerKey.address,
        member.address,
        other.address,
        global,
        pullKeys,
        otherPullKeys,
        SYSVAR_INSTRUCTIONS,
        address("SysvarRecentB1ockHashes11111111111111111111"),
        ...programs,
      ],
      programs,
    },
  };
});

/** Bench's side of the relay: its payer and the RPC record what reaches them. */
function bench(setUp = true) {
  const payer = recordingSigner(payerKey);
  const seen = {
    simulated: [] as string[],
    sent: [] as string[],
    confirmed: 0,
  };
  const deps: RelayDependencies = {
    memberWallet: async (id) => (id === MEMBER ? member.address : null),
    benchPayer: payer,
    allow: () => true,
    isSetUp: async () => setUp,
    rpc: {
      simulate: async (wire) => {
        seen.simulated.push(wire);
        return { err: null, logs: [] };
      },
      send: async (wire) => {
        seen.sent.push(wire);
      },
      confirm: async () => {
        seen.confirmed += 1;
        return { err: null };
      },
    },
  };
  return { deps, payer, seen };
}

// ---------------------------------------------------------------- the member's changes, as the browser builds them

/** A passkey check's data: one signature, its parts inside the instruction (pull-keys/encoding.ts's layout). */
function passkeyCheck(parts: {
  signature: Uint8Array;
  key: Uint8Array;
  message: Uint8Array;
}): Instruction {
  const data = new Uint8Array(16 + 64 + 33 + parts.message.length);
  const view = new DataView(data.buffer);
  data[0] = 1;
  view.setUint16(2, 16, true);
  view.setUint16(4, 0xffff, true);
  view.setUint16(6, 80, true);
  view.setUint16(8, 0xffff, true);
  view.setUint16(10, 113, true);
  view.setUint16(12, parts.message.length, true);
  view.setUint16(14, 0xffff, true);
  data.set(parts.signature, 16);
  data.set(parts.key, 80);
  data.set(parts.message, 113);
  return { programAddress: address(SECP256R1_PROGRAM), data };
}

const bytes = (length: number) =>
  fc.uint8Array({ minLength: length, maxLength: length });
const raw = (length: fc.Arbitrary<number>) =>
  length.map((n) => ({
    __kind: "Raw" as const,
    fields: [new Uint8Array(n).fill(0x61)] as const,
  }));
/** The client data's formats; now and then raw client data long enough to take the transaction past 4,096 bytes. */
const clientData: fc.Arbitrary<ClientDataArgs> = fc.oneof(
  { weight: 6, arbitrary: fc.constant({ __kind: "Standard" as const }) },
  { weight: 6, arbitrary: fc.constant({ __kind: "ChromeExtra" as const }) },
  { weight: 6, arbitrary: raw(fc.nat({ max: 40 })) },
  { weight: 1, arbitrary: raw(fc.integer({ min: 3_300, max: 3_700 })) }
);
const approval = fc.record({
  expiresAt: fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
  clientData,
});
const check = fc.record({
  signature: bytes(64),
  key: bytes(33),
  message: fc.uint8Array({ minLength: 37, maxLength: 120 }),
});

/** What may vary in a member's own change: which, its keys and approvals, the checks, the budget, the blockhash. */
const changeOfTheirs = fc.record({
  kind: fc.constantFrom<Kind>("register", "add", "remove", "start", "cancel"),
  key: bytes(33),
  approvals: fc.tuple(approval, approval),
  checks: fc.tuple(check, check),
  computeUnitLimit: fc.integer({ min: 1, max: CU_CAP }),
  loaded: fc.integer({ min: 1, max: LOADED_CAP }),
  // Bench's pages set no priority fee, and the relay takes none (decided
  // 2026-11-13); the budget changes try them.
  priorityFee: fc.constant(undefined),
  blockhash: bytes(32),
  /** Whether the member finished signing up and accepted the terms: a first passkey needs both. */
  setUp: fc.oneof(
    { weight: 9, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) }
  ),
});

type ChangeOfTheirs =
  typeof changeOfTheirs extends fc.Arbitrary<infer T> ? T : never;

async function build(input: ChangeOfTheirs): Promise<Uint8Array> {
  const owner = createNoopSigner(member.address);
  const [first, second] = input.approvals;
  // The program's accounts given, so that no address is derived per case.
  const { global, pullKeys } = expected;
  const instruction = {
    register: () =>
      getRegisterPullKeyInstruction({
        payer: createNoopSigner(payerKey.address),
        owner,
        global,
        pullKeys,
        key: input.key,
        proof: first,
      }),
    add: () =>
      getAddPullKeyInstruction({
        owner,
        global,
        pullKeys,
        newKey: input.key,
        approval: first,
        proof: second,
      }),
    remove: () =>
      getRemovePullKeyInstruction({
        owner,
        global,
        pullKeys,
        key: input.key,
        approval: first,
      }),
    start: () =>
      getStartPullKeyRecoveryInstruction({
        owner,
        global,
        pullKeys,
        newKey: input.key,
        proof: first,
      }),
    cancel: () =>
      getCancelPullKeyRecoveryInstruction({
        global,
        pullKeys,
        approval: first,
      }),
  }[input.kind]();
  const checks = input.checks
    .slice(0, KINDS[input.kind].passkeys)
    .map(passkeyCheck);
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayer(payerKey.address, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          // Any 32 bytes, in base58.
          blockhash: addressAt(input.blockhash) as string as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions([...checks, instruction], m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: input.computeUnitLimit,
          loadedAccountsDataSizeLimit: input.loaded,
          ...(input.priorityFee === undefined
            ? {}
            : { priorityFeeLamports: input.priorityFee }),
        },
        m
      )
  );
  const wire = getBase64Encoder().encode(
    getBase64EncodedWireTransaction(compileTransaction(message))
  );
  const parsed = parseV1(Uint8Array.from(wire));
  if (!parsed.ok)
    throw new Error(`kit wrote what v1-wire can't read: ${parsed.why}`);
  // Signed in the member's browser.
  return encodeV1(await resign(parsed.tx, [member]));
}

// ---------------------------------------------------------------- the properties

const send = (wire: Uint8Array, deps: RelayDependencies) =>
  outcomeOf(
    () =>
      relayPullKeyTransaction(
        {
          memberId: MEMBER,
          transaction: getBase64Decoder().decode(wire),
        },
        deps
      ),
    (error): error is RelayError => error instanceof RelayError
  );

const survey = createSurvey("pull-key relay");
afterAll(() => survey.print());

/**
 * One case: the member's own change, built as their browser builds it, then
 * `change`, then signed again by the member (or not). The relay must do
 * exactly what the statement says. Returns what went wrong, or null.
 */
async function oneCase(
  input: ChangeOfTheirs,
  change: Change,
  signAgain: boolean
): Promise<string | null> {
  let wire = applyChange(await build(input), change, context);
  if (signAgain) {
    const parsed = parseV1(wire);
    wire = parsed.ok
      ? encodeV1(await resign(parsed.tx, [member]))
      : await resignLoosely(wire, member);
  }
  const verdict = await allowed(wire, expected, input.setUp);
  const { deps, payer, seen } = bench(input.setUp);
  const outcome = await send(wire, deps);
  survey.count(verdict.allowed ? `allowed ${verdict.why}` : verdict.why);
  const wrong =
    judge(verdict, outcome, {
      signed: payer.signed.length,
      simulated: seen.simulated.length,
      sent: seen.sent.length,
    }) ??
    (outcome.kind === "accepted"
      ? await sentAsSigned(seen.sent, wire, payerKey.address)
      : null);
  if (!wrong) return null;
  const report = `${wrong}: ${input.kind} setUp=${input.setUp} ${describeChange(change)} signAgain=${signAgain} → statement: ${verdict.allowed ? "allowed" : `refused (${verdict.why})`}; relay: ${describeOutcome(outcome)}`;
  survey.note(
    `${wrong} | ${change.kind} | ${verdict.why} | ${outcome.kind === "refused" ? outcome.code : outcome.kind}`,
    report
  );
  return SURVEY ? null : report;
}

/** Cases of each kind of change, by default: 48 cases of change, 960 in all. */
const RUNS_PER_KIND = 20;

describe("the pull-key relay, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `a member's own change, then ${kind}, signed again: Bench signs exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(
            changeOfTheirs,
            arbitrary,
            fc.constant(true),
            async (input, change, signAgain) => {
              const wrong = await oneCase(input, change, signAgain);
              if (wrong) throw new Error(wrong);
            }
          ),
          propertyOptions(RUNS_PER_KIND)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }

  test(
    "a member's own change, changed in any way and not signed again: the member's signature no longer matches, so nothing changed may be signed",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          changeOfTheirs,
          // Any change, and often one in the signatures alone, which leaves
          // the message as it was: then only the signature check refuses.
          changeArbitrary({ signatureSlot: 30 }),
          async (input, change) => {
            const wrong = await oneCase(input, change, false);
            if (wrong) throw new Error(wrong);
          }
        ),
        propertyOptions(200)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the unchanged change of every kind is relayed, a first passkey only after the sign-up (the statement's own check)",
    async () => {
      await fc.assert(
        fc.asyncProperty(changeOfTheirs, async (input) => {
          // Half the members haven't finished signing up.
          const setUp = input.key[0] % 2 === 0;
          const wire = await build(input);
          const verdict = await allowed(wire, expected, setUp);
          const { deps } = bench(setUp);
          expect((await send(wire, deps)).kind).toBe(
            verdict.allowed ? "accepted" : "refused"
          );
          // Only raw client data too long for a transaction makes one too
          // large, and only a first passkey asks for the sign-up.
          expect(
            verdict.allowed ||
              verdict.why === "too large" ||
              verdict.why === "a first passkey before the sign-up"
          ).toBe(true);
        }),
        propertyOptions(80)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});
