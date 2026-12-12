import "./test-env";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  AccountRole,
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
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  getDlmmWithdrawAllInstructionDataEncoder,
  type ClientDataArgs,
} from "../../generated/bench";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { buildDlmmWithdrawAllInstruction } from "../dlmm/pull";
import {
  expectedAccounts,
  PULL_ACCOUNTS,
  type RecordedPool,
  type Role,
} from "../dlmm/test-instructions";
import { propertyOptions } from "../property-testing";
import {
  JITO_DONT_FRONT_ADDRESS,
  JITO_TIP_ACCOUNTS,
  MAX_TIP_LAMPORTS,
  MIN_TIP_LAMPORTS,
} from "../pull/jito";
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
  type Verdict,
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
import { relayPull, PullError, type PullRelayDependencies } from "./pull-relay";
import type { PullSubmission } from "./pull-submitter";
import { liveDlmmToken, recordedAccounts } from "./test-dlmm-pull";
import { accountsOf as messageAccounts } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  type FakeChain,
} from "./test-token-chain";

/**
 * The pull relay for a token on DLMM Pro against an independent statement of
 * what it allows: the relay's rules, with `dlmm_withdraw_all`'s 36 accounts
 * and their roles as the program's interface has them
 * (app/lib/dlmm/test-instructions.ts, written by hand and derived from raw
 * seeds here, never from the app's builders), DLMM Pro's cap of 600,000
 * compute units, and what Bench's payer may end with: higher by exactly what
 * others had sent to the four addresses it lends rent for (the wrapped-SOL
 * account's gift up to its rent, the temporary order's three accounts' whole
 * where the pull made an order; measured to the lamport, run 3 of the DLMM
 * Pro build's parts 7 to 9).
 */

const CU_CAP = 600_000;
const LOADED_CAP = 32 * 1024 * 1024;
const PRIORITY_CAP = 20_000n;
const MIN_TIP = MIN_TIP_LAMPORTS;
const MAX_TIP = MAX_TIP_LAMPORTS;
/** An SPL Token account's rent on the made-up chain: what Bench's payer lends for the wrapped-SOL account. */
const WSOL_RENT = (128n + 165n) * 5_080n;
/** The least a transfer leaves at a new address on the made-up chain: an empty account's rent. */
const LEAST = 128n * 5_080n;
const SYSTEM = address("11111111111111111111111111111111");

type Name = "alice" | "bob";
const ID: Record<Name, string> = {
  alice: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a21",
  bob: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a22",
};

let payerKey: TestKey;
let keys: Record<Name, TestKey>;
/** Each owner's token: a mint of its own on one of the pools the real program recorded. */
let tokens: Record<
  Name,
  { mint: Address; recorded: RecordedPool; pool: DlmmPoolAccounts }
>;
/** Each owner's dlmm_withdraw_all as the browser builds it, to put an approval's data in. */
let withdrawAll: Record<Name, Instruction>;
/** dlmm_withdraw_all's accounts and roles for each owner, from the hand-written list. */
let accountsOf: Record<Name, Array<[Address, Role]>>;
/** The four addresses each owner's pull lends rent for: the wrapped-SOL account, then the order's three. */
let lentFor: Record<Name, readonly [Address, Address, Address, Address]>;
let chain: FakeChain;
let context: (wallet: Address) => ChangeContext;

beforeAll(async () => {
  payerKey = await testKey(1);
  keys = { alice: await testKey(311), bob: await testKey(312) };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  tokens = {} as typeof tokens;
  withdrawAll = {} as typeof withdrawAll;
  accountsOf = {} as typeof accountsOf;
  lentFor = {} as typeof lentFor;
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
    DLMM_PRO_PROGRAM_ADDRESS,
  ];
  const addresses: Address[] = [
    payerKey.address,
    keys.alice.address,
    keys.bob.address,
    ...programs,
    JITO_DONT_FRONT_ADDRESS,
    JITO_TIP_ACCOUNTS[0],
    JITO_TIP_ACCOUNTS[5],
  ];
  for (const [name, seed, at] of [
    ["alice", 411, 0],
    ["bob", 412, 1],
  ] as const) {
    const mint = (await testKey(seed)).address;
    const recordedToken = vectors.tokens[at];
    await liveDlmmToken(chain, keys[name].address, mint, {}, recordedToken);
    const recorded: RecordedPool = {
      ...recordedToken,
      mint,
      owner: keys[name].address,
    };
    const pool = await recordedAccounts(recordedToken);
    tokens[name] = { mint, recorded, pool };
    withdrawAll[name] = await buildDlmmWithdrawAllInstruction({
      payer: payerKey.address,
      owner: keys[name].address,
      mint,
      accounts: pool,
      approval: { expiresAt: 0n, clientData: { __kind: "Standard" } },
    });
    const want = await expectedAccounts(
      recorded,
      { payer: payerKey.address, owner: keys[name].address },
      BENCH_PROGRAM_ADDRESS
    );
    accountsOf[name] = PULL_ACCOUNTS.map(([account, role]) => [
      want[account],
      role,
    ]);
    lentFor[name] = [
      want.pullWsol,
      want.orderNftMint,
      want.orderNftAccount,
      want.limitOrder,
    ];
    addresses.push(...Object.values(want));
  }
  // Bench's payer holds SOL, as on a cluster: what a simulation moves it from.
  chain.set({
    address: payerKey.address,
    owner: SYSTEM,
    lamports: 10_000_000_000n,
    executable: false,
    data: new Uint8Array(),
  });
  const pool = [...new Set(addresses)];
  context = (wallet) => ({
    payer: payerKey.address,
    member: wallet,
    // dlmm_withdraw_all, after the passkey check (the tip may follow it).
    focus: 1,
    caps: {
      computeUnitLimit: CU_CAP,
      loadedAccountsDataSizeLimit: LOADED_CAP,
      priorityFee: Number(PRIORITY_CAP),
      heapSize: 256 * 1024,
    },
    pool: { addresses: pool, programs },
  });
});

// ---------------------------------------------------------------- the statement

const no = (why: string): Verdict => ({ allowed: false, why });

/** A passkey approval in Borsh (expires_at, client data's format); its end, or -1. */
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

/**
 * What the relay may sign for `owner`, whose live token is on DLMM Pro: a
 * version 1 transaction a cluster can take, paid by the owner's wallet, its
 * budget set and within DLMM Pro's caps and nothing else in its config;
 * exactly the passkey check (secp256r1, no accounts, one signature),
 * `dlmm_withdraw_all` of Bench's program for this owner and token (its data
 * its discriminator and one approval, read in full; its 36 accounts and
 * their roles exactly the hand-written list's, Bench's payer its payer) and,
 * exactly where pulls go through Jito, after it the tip; no other account;
 * signers exactly the payer and the wallet; writable exactly what those
 * instructions write; Bench's payer's slot empty; the wallet's signature
 * valid.
 */
async function allowed(
  wire: Uint8Array,
  name: Name,
  tip: boolean
): Promise<Verdict> {
  const owner = keys[name].address;
  const payer = payerKey.address;
  if (wire.length > 4096) return no("too large");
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
  if (accounts[0] !== owner) return no("fee payer");
  const ixs = tx.instructions;
  if (ixs.length !== (tip ? 3 : 2)) return no("instructions");
  const roleOf = (i: number): Role =>
    isSigner(tx, i)
      ? isWritable(tx, i)
        ? "WS"
        : ("RS" as Role)
      : isWritable(tx, i)
        ? "W"
        : "R";

  const [check, pull, transfer] = ixs;
  if (accounts[check.program] !== SECP256R1_PROGRAM) return no("passkey check");
  if (check.accounts.length) return no("passkey check with accounts");
  if (check.data[0] !== 1) return no("passkey check of other than one");

  if (accounts[pull.program] !== BENCH_PROGRAM_ADDRESS) return no("program");
  if (
    !sameBytes(
      pull.data.subarray(0, 8),
      anchorDiscriminator("dlmm_withdraw_all")
    )
  )
    return no("not dlmm_withdraw_all");
  if (readApproval(pull.data, 8) !== pull.data.length)
    return no("dlmm_withdraw_all data");
  const want = accountsOf[name];
  if (pull.accounts.length !== want.length)
    return no("dlmm_withdraw_all accounts");
  for (const [i, [account, role]] of want.entries()) {
    if (accounts[pull.accounts[i]] !== account)
      return no("dlmm_withdraw_all accounts");
    if (roleOf(pull.accounts[i]) !== role) return no("dlmm_withdraw_all roles");
  }
  const writable = new Set<Address>(
    want.filter(([, role]) => role !== "R").map(([account]) => account)
  );
  const named = new Set<Address>([
    ...want.map(([account]) => account),
    SECP256R1_PROGRAM as Address,
    BENCH_PROGRAM_ADDRESS,
  ]);
  if (tip) {
    if (accounts[transfer.program] !== SYSTEM) return no("tip program");
    if (transfer.accounts.length !== 3 || transfer.data.length !== 12)
      return no("tip shape");
    const [from, to, marker] = transfer.accounts;
    if (accounts[from] !== owner || roleOf(from) !== "WS")
      return no("tip payer");
    if (!JITO_TIP_ACCOUNTS.includes(accounts[to]) || roleOf(to) !== "W")
      return no("tip account");
    if (accounts[marker] !== JITO_DONT_FRONT_ADDRESS || roleOf(marker) !== "R")
      return no("tip marker");
    const view = new DataView(transfer.data.buffer, transfer.data.byteOffset);
    const lamports = view.getBigUint64(4, true);
    if (
      view.getUint32(0, true) !== 2 ||
      lamports < MIN_TIP ||
      lamports > MAX_TIP
    )
      return no("tip amount");
    named.add(SYSTEM).add(accounts[to]).add(JITO_DONT_FRONT_ADDRESS);
    writable.add(accounts[to]);
  }
  if (
    accounts.length !== named.size ||
    accounts.some((account) => !named.has(account))
  )
    return no("an account it doesn't use");
  const signers = accounts.filter((_, i) => isSigner(tx, i));
  if (
    signers.length !== 2 ||
    !signers.includes(payer) ||
    !signers.includes(owner)
  )
    return no("signers");
  if (
    accounts.some((account, i) => isWritable(tx, i) !== writable.has(account))
  )
    return no("writable");
  const message = wire.subarray(0, parsed.messageLength);
  if (tx.signatures[accounts.indexOf(payer)].some((byte) => byte !== 0))
    return no("Bench's payer's slot filled");
  if (!(await signedBy(owner, tx.signatures[accounts.indexOf(owner)], message)))
    return no("the wallet's signature");
  return { allowed: true, why: tip ? "pull with tip" : "pull" };
}

// ---------------------------------------------------------------- the relay

/**
 * What the simulated pull does: Bench's payer's lamports move by
 * `payerMoves`; the order's three accounts end closed (0) where the pull
 * made an order, else untouched; and the node answers every account's
 * balances (Agave), the watched accounts after the pull only, or neither
 * (only Bench's payer after).
 */
type Simulated = {
  payerMoves: bigint;
  orderMade: boolean;
  node: "balances" | "watched" | "neither";
};

function bench(
  name: Name,
  tip: boolean,
  simulated: Simulated = { payerMoves: 0n, orderMade: true, node: "balances" }
) {
  const payer = recordingSigner(payerKey);
  const seen = { simulated: [] as string[], submitted: [] as PullSubmission[] };
  const lamportsOf = (at: Address) => chain.accounts.get(at)?.lamports ?? 0n;
  const order = new Set<Address>(lentFor[name].slice(1));
  const after = (at: Address, benchPayer: Address) =>
    at === benchPayer
      ? lamportsOf(at) + simulated.payerMoves
      : // A pull closes its wrapped-SOL account, and its order's accounts
        // where it made one.
        at === lentFor[name][0] || (order.has(at) && simulated.orderMade)
        ? 0n
        : lamportsOf(at);
  const deps: PullRelayDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) =>
      id === ID.alice
        ? keys.alice.address
        : id === ID.bob
          ? keys.bob.address
          : null,
    allow: () => true,
    benchPayer: payer,
    rpc: {
      simulate: async (wire, benchPayer, watch) => {
        seen.simulated.push(wire);
        const accounts = messageAccounts(wire);
        return {
          err: null,
          logs: [],
          balances:
            simulated.node === "balances"
              ? {
                  before: accounts.map(lamportsOf),
                  after: accounts.map((at) => after(at, benchPayer)),
                }
              : null,
          benchPayerAfter: after(benchPayer, benchPayer),
          ...(watch
            ? {
                watchedAfter:
                  simulated.node === "neither"
                    ? null
                    : watch.map((at) => after(at, benchPayer)),
              }
            : {}),
        };
      },
    },
    submitter: {
      submit: async (submission) => {
        seen.submitted.push(submission);
        return { status: "landed" };
      },
    },
    tip,
  };
  return { deps, payer, seen };
}

const send = (name: Name, wire: Uint8Array, deps: PullRelayDependencies) =>
  outcomeOf(
    () =>
      relayPull(
        {
          memberId: ID[name],
          transaction: getBase64Decoder().decode(wire),
          lastValidBlockHeight: 1_000n,
        },
        deps
      ),
    (error): error is PullError => error instanceof PullError
  );

// ---------------------------------------------------------------- the owner's pull, as their browser builds it

const bytes = (length: number) =>
  fc.uint8Array({ minLength: length, maxLength: length });
const raw = (length: fc.Arbitrary<number>) =>
  length.map((n) => ({
    __kind: "Raw" as const,
    fields: [new Uint8Array(n).fill(0x61)] as const,
  }));
const clientData: fc.Arbitrary<ClientDataArgs> = fc.oneof(
  { weight: 6, arbitrary: fc.constant({ __kind: "Standard" as const }) },
  { weight: 6, arbitrary: fc.constant({ __kind: "ChromeExtra" as const }) },
  { weight: 6, arbitrary: raw(fc.nat({ max: 40 })) },
  { weight: 1, arbitrary: raw(fc.integer({ min: 2_700, max: 3_100 })) }
);

/** What an owner may get wrong about the tip, one thing at a time: each is checked by itself. */
const ODD = [
  "a tip where pulls don't take one, or none where they do",
  "a tip from Bench's payer",
  "a tip to the marker's account",
  "a tip to an account that isn't Jito's",
  "a tip below the minimum",
  "a tip over the maximum",
  "another marker",
  "another System instruction",
  "a tip with a byte more",
] as const;
type Odd = (typeof ODD)[number] | "nothing";

/**
 * What may vary: whose pull, whether pulls go through Jito (`tip`, the
 * relay's side), the approval and the passkey check, the budget, the
 * blockhash, and with `odd` one thing about the tip that isn't as the
 * owner's browser makes it.
 */
function pulls(oddOnes: fc.Arbitrary<Odd>) {
  return fc
    .record({
      odd: oddOnes,
      owner: fc.constantFrom<Name>("alice", "bob"),
      tip: fc.boolean(),
      jitoAccount: fc.constantFrom(...JITO_TIP_ACCOUNTS),
      lamports: fc.bigInt({ min: MIN_TIP, max: MAX_TIP }),
      below: fc.bigInt({ min: 0n, max: MIN_TIP - 1n }),
      above: fc.bigInt({ min: MAX_TIP + 1n, max: 10n ** 12n }),
      kind: fc.constantFrom(0, 3, 4, 11),
      extra: fc.uint8Array({ minLength: 1, maxLength: 4 }),
      expiresAt: fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
      clientData,
      signature: bytes(64),
      key: bytes(33),
      message: fc.uint8Array({ minLength: 37, maxLength: 120 }),
      // Now and then one above 400,000, below DLMM Pro's cap.
      computeUnitLimit: fc.oneof(
        { weight: 3, arbitrary: fc.integer({ min: 1, max: CU_CAP }) },
        { weight: 1, arbitrary: fc.integer({ min: 400_001, max: CU_CAP }) }
      ),
      loaded: fc.integer({ min: 1, max: LOADED_CAP }),
      blockhash: bytes(32),
    })
    .map(
      ({ odd, jitoAccount, lamports, below, above, kind, extra, ...usual }) => {
        const tip = odd === "nothing" ? usual.tip : true;
        return {
          ...usual,
          odd,
          // A tip that is wrong is only looked at where pulls take one.
          tip:
            odd === "a tip where pulls don't take one, or none where they do"
              ? usual.tip
              : tip,
          carriesTip: (odd ===
          "a tip where pulls don't take one, or none where they do"
            ? "the other way"
            : "as the relay expects") as
            "the other way" | "as the relay expects",
          tipFrom: (odd === "a tip from Bench's payer" ? "payer" : "owner") as
            "payer" | "owner",
          tipAccount:
            odd === "a tip to the marker's account"
              ? JITO_DONT_FRONT_ADDRESS
              : odd === "a tip to an account that isn't Jito's"
                ? // Any other account: kit won't write a program it calls as writable.
                  address("Stake11111111111111111111111111111111111111")
                : jitoAccount,
          tipLamports:
            odd === "a tip below the minimum"
              ? below
              : odd === "a tip over the maximum"
                ? above
                : lamports,
          tipMarker:
            odd === "another marker"
              ? JITO_TIP_ACCOUNTS[3]
              : JITO_DONT_FRONT_ADDRESS,
          tipKind: odd === "another System instruction" ? kind : 2,
          tipExtra: odd === "a tip with a byte more" ? extra : new Uint8Array(),
        };
      }
    );
}

/** Mostly the pull the owner's browser builds, so that the change decides. */
const pullOfTheirs = pulls(
  fc.oneof(
    { weight: 12, arbitrary: fc.constant<Odd>("nothing") },
    { weight: 1, arbitrary: fc.constantFrom<Odd>(...ODD) }
  )
);
/** The pull exactly as the owner's browser builds it. */
const ownPull = pulls(fc.constant<Odd>("nothing"));
type PullOfTheirs =
  typeof pullOfTheirs extends fc.Arbitrary<infer T> ? T : never;

function passkeyCheck(input: PullOfTheirs): Instruction {
  const data = new Uint8Array(16 + 64 + 33 + input.message.length);
  const view = new DataView(data.buffer);
  data[0] = 1;
  view.setUint16(2, 16, true);
  view.setUint16(4, 0xffff, true);
  view.setUint16(6, 80, true);
  view.setUint16(8, 0xffff, true);
  view.setUint16(10, 113, true);
  view.setUint16(12, input.message.length, true);
  view.setUint16(14, 0xffff, true);
  data.set(input.signature, 16);
  data.set(input.key, 80);
  data.set(input.message, 113);
  return { programAddress: address(SECP256R1_PROGRAM), data };
}

async function build(input: PullOfTheirs): Promise<Uint8Array> {
  const instructions: Instruction[] = [
    passkeyCheck(input),
    {
      ...withdrawAll[input.owner],
      data: getDlmmWithdrawAllInstructionDataEncoder().encode({
        approval: { expiresAt: input.expiresAt, clientData: input.clientData },
      }),
    },
  ];
  const carries =
    input.carriesTip === "as the relay expects" ? input.tip : !input.tip;
  if (carries) {
    // The tip as jito.ts builds it, but for what the owner chose.
    const data = new Uint8Array(12 + input.tipExtra.length);
    const view = new DataView(data.buffer);
    view.setUint32(0, input.tipKind, true);
    view.setBigUint64(4, input.tipLamports & (2n ** 64n - 1n), true);
    data.set(input.tipExtra, 12);
    instructions.push({
      programAddress: SYSTEM,
      accounts: [
        {
          address:
            input.tipFrom === "payer"
              ? payerKey.address
              : keys[input.owner].address,
          role: AccountRole.WRITABLE_SIGNER,
        },
        { address: input.tipAccount, role: AccountRole.WRITABLE },
        { address: input.tipMarker, role: AccountRole.READONLY },
      ],
      data,
    });
  }
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(keys[input.owner].address),
        m
      ),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: addressAt(input.blockhash) as string as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: input.computeUnitLimit,
          loadedAccountsDataSizeLimit: input.loaded,
        },
        m
      )
  );
  const parsed = parseV1(
    Uint8Array.from(
      getBase64Encoder().encode(
        getBase64EncodedWireTransaction(compileTransaction(message))
      )
    )
  );
  if (!parsed.ok)
    throw new Error(`kit wrote what v1-wire can't read: ${parsed.why}`);
  return encodeV1(await resign(parsed.tx, [keys[input.owner]]));
}

// ---------------------------------------------------------------- the properties

const survey = createSurvey("pull relay, DLMM Pro");
afterAll(() => survey.print());

/** One case: an owner's pull, then `change`, then signed again by the owner (or not). Returns what went wrong, or null. */
async function oneCase(
  input: PullOfTheirs,
  change: Change,
  signAgain: boolean
): Promise<string | null> {
  const owner = keys[input.owner];
  let wire = applyChange(await build(input), change, context(owner.address));
  if (signAgain) {
    const parsed = parseV1(wire);
    wire = parsed.ok
      ? encodeV1(await resign(parsed.tx, [owner]))
      : await resignLoosely(wire, owner);
  }
  const verdict = await allowed(wire, input.owner, input.tip);
  survey.count(verdict.allowed ? `allowed ${verdict.why}` : verdict.why);
  const { deps, payer, seen } = bench(input.owner, input.tip);
  const outcome = await send(input.owner, wire, deps);
  const wrong =
    judge(verdict, outcome, {
      signed: payer.signed.length,
      simulated: seen.simulated.length,
      sent: seen.submitted.length,
    }) ??
    (outcome.kind === "accepted"
      ? await sentAsSigned(
          seen.submitted.map((s) => s.wire),
          wire,
          payerKey.address
        )
      : null);
  if (!wrong) return null;
  const report = `${wrong}: ${input.owner} tip=${input.tip} (${input.odd}) ${describeChange(change)} signAgain=${signAgain} → statement: ${verdict.allowed ? "allowed" : `refused (${verdict.why})`}; relay: ${describeOutcome(outcome)}`;
  survey.note(
    `${wrong} | ${change.kind} | ${verdict.why} | ${outcome.kind === "refused" ? outcome.code : outcome.kind}`,
    report
  );
  return SURVEY ? null : report;
}

/** Cases of each kind of change, by default: 48 cases of change, 576 in all (a pull's addresses take a while to work out). */
const RUNS_PER_KIND = 12;

describe("the pull relay for a token on DLMM Pro, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `an owner's pull, then ${kind}, signed again: Bench signs and submits exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(pullOfTheirs, arbitrary, async (input, change) => {
            const wrong = await oneCase(input, change, true);
            if (wrong) throw new Error(wrong);
          }),
          propertyOptions(RUNS_PER_KIND)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }

  test(
    "an owner's pull, changed in any way and not signed again: nothing changed may be signed",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          pullOfTheirs,
          // Any change, and often one in the signatures alone, which leaves
          // the message as it was: then only the signature check refuses.
          changeArbitrary({ signatureSlot: 30 }),
          async (input, change) => {
            const wrong = await oneCase(input, change, false);
            if (wrong) throw new Error(wrong);
          }
        ),
        propertyOptions(100)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the owner's own pull, with or without the tip, is relayed, within DLMM Pro's cap (the statement's own check)",
    async () => {
      await fc.assert(
        fc.asyncProperty(ownPull, async (input) => {
          const wire = await build(input);
          const verdict = await allowed(wire, input.owner, input.tip);
          const { deps } = bench(input.owner, input.tip);
          expect((await send(input.owner, wire, deps)).kind).toBe(
            verdict.allowed ? "accepted" : "refused"
          );
          expect(verdict.allowed || verdict.why === "too large").toBe(true);
        }),
        propertyOptions(30)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the owner's pull, whatever lies at the four addresses and whatever the simulation shows of Bench's payer: relayed exactly when the payer ends higher by what the gifts spared it, and by nothing else",
    async () => {
      const gift = fc.oneof(
        { weight: 3, arbitrary: fc.constant(0n) },
        {
          weight: 2,
          arbitrary: fc.constantFrom(
            LEAST,
            WSOL_RENT - 1n,
            WSOL_RENT,
            WSOL_RENT + 1n
          ),
        },
        { weight: 1, arbitrary: fc.bigInt({ min: LEAST, max: 10n ** 9n }) }
      );
      await fc.assert(
        fc.asyncProperty(
          ownPull,
          fc.record({
            node: fc.constantFrom(
              "balances" as const,
              "watched" as const,
              "neither" as const
            ),
            orderMade: fc.boolean(),
            gifts: fc.tuple(gift, gift, gift, gift),
            moves: fc.oneof(
              {
                weight: 3,
                arbitrary: fc.constant("as the program does" as const),
              },
              {
                weight: 1,
                arbitrary: fc.constant("as no order would" as const),
              },
              {
                weight: 2,
                arbitrary: fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n }),
              },
              {
                weight: 1,
                arbitrary: fc.constantFrom(
                  -1n,
                  1n,
                  -15_000n,
                  -100_000n,
                  WSOL_RENT,
                  -WSOL_RENT
                ),
              }
            ),
          }),
          async (input, sim) => {
            // What lies at each of the four addresses, sent by anyone.
            const at = lentFor[input.owner];
            for (const [index, lamports] of sim.gifts.entries())
              if (lamports > 0n)
                chain.set({
                  address: at[index],
                  owner: SYSTEM,
                  lamports,
                  executable: false,
                  data: new Uint8Array(),
                });
              else chain.accounts.delete(at[index]);
            const [wsol, ...order] = sim.gifts;
            const base = wsol < WSOL_RENT ? wsol : WSOL_RENT;
            const all = order.reduce((sum, lamports) => sum + lamports, 0n);
            const exact = base + (sim.orderMade ? all : 0n);
            const moves =
              sim.moves === "as the program does"
                ? exact
                : sim.moves === "as no order would"
                  ? sim.orderMade
                    ? base
                    : base + all
                  : sim.moves;
            // Where the node says what the order's accounts end with, only
            // the exact value; where it doesn't, either value an order or
            // none would leave.
            const takes =
              sim.node === "neither"
                ? moves === base || moves === base + all
                : moves === exact;
            const wire = await build(input);
            const shape = await allowed(wire, input.owner, input.tip);
            const { deps, payer, seen } = bench(input.owner, input.tip, {
              payerMoves: moves,
              orderMade: sim.orderMade,
              node: sim.node,
            });
            const outcome = await send(input.owner, wire, deps);
            const report = `${input.owner} tip=${input.tip} gifts=${sim.gifts.join("/")} order=${sim.orderMade} node=${sim.node} moves=${moves} → shape: ${shape.allowed ? "allowed" : shape.why}; relay: ${describeOutcome(outcome)}`;
            if (!shape.allowed) {
              const wrong = judge(shape, outcome, {
                signed: payer.signed.length,
                simulated: seen.simulated.length,
                sent: seen.submitted.length,
              });
              if (wrong) throw new Error(`${wrong}: ${report}`);
              return;
            }
            if (takes) {
              if (outcome.kind !== "accepted")
                throw new Error(`refused what is allowed: ${report}`);
              const wrong = await sentAsSigned(
                seen.submitted.map((sent) => sent.wire),
                wire,
                payerKey.address
              );
              if (wrong) throw new Error(`${wrong}: ${report}`);
              return;
            }
            if (
              outcome.kind !== "refused" ||
              outcome.code !== "payer_changed" ||
              outcome.status !== 422 ||
              seen.simulated.length !== 1 ||
              payer.signed.length !== 0 ||
              seen.submitted.length !== 0
            )
              throw new Error(`not refused as payer_changed: ${report}`);
          }
        ),
        propertyOptions(80)
      );
      for (const name of ["alice", "bob"] as const)
        for (const at of lentFor[name]) chain.accounts.delete(at);
    },
    PROPERTY_TIMEOUT_MS
  );

  for (const odd of ODD) {
    test(
      `an owner's pull with ${odd}, unchanged: relayed exactly when the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(pulls(fc.constant(odd)), async (input) => {
            const wrong = await oneCase(input, { kind: "none" }, true);
            if (wrong) throw new Error(wrong);
          }),
          propertyOptions(8)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }
});
