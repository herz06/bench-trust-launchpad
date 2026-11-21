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
import {
  BENCH_PROGRAM_ADDRESS,
  getWithdrawAllInstructionDataEncoder,
  type ClientDataArgs,
} from "../../generated/bench";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
} from "../launch-addresses";
import { propertyOptions } from "../property-testing";
import { findPullAccounts } from "../pull/accounts";
import {
  JITO_DONT_FRONT_ADDRESS,
  JITO_TIP_ACCOUNTS,
  MAX_TIP_LAMPORTS,
  MIN_TIP_LAMPORTS,
} from "../pull/jito";
import { buildWithdrawAllInstruction } from "../pull/transactions";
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
import { CONFIG, liveToken } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  type FakeChain,
} from "./test-token-chain";
import { accountsOf as messageAccounts } from "./test-pull";

/**
 * The pull relay against an independent statement of what it allows
 * (docs/creator-withdrawal-model.md, Pull without warning 1, 3 and 5; the
 * relay's own comments). A signed-in owner builds their pull as their
 * browser does, paid by their own wallet (decided 2026-11-13), with or
 * without Jito's tip, changes it in any way the catalogue knows, signs it
 * again with their own wallet (or not), and sends it. The simulation then
 * shows what the pull does to Bench's payer's lamports, which must be
 * nothing (but for a gift lying at the wrapped-SOL address). Nothing is
 * logged by the relay, so nothing here looks at logs.
 */

const CU_CAP = 400_000;
const LOADED_CAP = 8 * 1024 * 1024;
/** The cap the relays had until 2026-11-13: still a value worth trying. */
const PRIORITY_CAP = 20_000n;
/** The tip's limits as the relay enforces them (0.005 SOL at the most since 2026-11-19). */
const MIN_TIP = MIN_TIP_LAMPORTS;
const MAX_TIP = MAX_TIP_LAMPORTS;
/** An SPL Token account's rent at 5,080 lamports a byte and 128 bytes more: what Bench's payer lends for the wrapped-SOL account. */
const WSOL_RENT = (128n + 165n) * 5_080n;
const SYSTEM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const WSOL = address("So11111111111111111111111111111111111111112");
const SYSVAR_INSTRUCTIONS = address(
  "Sysvar1nstructions1111111111111111111111111"
);

type Name = "alice" | "bob";
const ID: Record<Name, string> = {
  alice: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a11",
  bob: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a12",
};

let payerKey: TestKey;
let keys: Record<Name, TestKey>;
let tokens: Record<Name, { mint: Address; pool: Address }>;
/** Each owner's withdraw_all as the browser builds it, to put an approval's data in. */
let withdrawAll: Record<Name, Instruction>;
/** withdraw_all's accounts for each owner, worked out once: PDAs take a while. */
let accountsOf: Record<Name, Array<[Address, Role]>>;
let chain: FakeChain;
let context: (wallet: Address) => ChangeContext;
/** Each owner's wrapped-SOL address, where a gift may lie. */
let pullWsolOf: Record<Name, Address>;

beforeAll(async () => {
  payerKey = await testKey(1);
  keys = { alice: await testKey(301), bob: await testKey(302) };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  tokens = {} as typeof tokens;
  for (const [name, seed] of [
    ["alice", 401],
    ["bob", 402],
  ] as const) {
    const mint = (await testKey(seed)).address;
    const { pool } = await findLaunchAddresses({ mint, dammConfig: CONFIG });
    await liveToken(chain, keys[name].address, mint, pool);
    tokens[name] = { mint, pool };
  }
  withdrawAll = {} as typeof withdrawAll;
  accountsOf = {} as typeof accountsOf;
  for (const name of ["alice", "bob"] as const) {
    withdrawAll[name] = await buildWithdrawAllInstruction({
      payer: payerKey.address,
      owner: keys[name].address,
      ...tokens[name],
      approval: { expiresAt: 0n, clientData: { __kind: "Standard" } },
    });
    accountsOf[name] = await withdrawAllAccounts(
      keys[name].address,
      tokens[name]
    );
  }
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
    TOKEN_PROGRAM,
    DAMM_V2_PROGRAM_ADDRESS,
  ];
  const addresses: Address[] = [
    payerKey.address,
    keys.alice.address,
    keys.bob.address,
    ...programs,
    WSOL,
    SYSVAR_INSTRUCTIONS,
    JITO_DONT_FRONT_ADDRESS,
    JITO_TIP_ACCOUNTS[0],
    JITO_TIP_ACCOUNTS[5],
  ];
  // Bench's payer holds SOL, as on a cluster: what a simulation moves it from.
  chain.set({
    address: payerKey.address,
    owner: SYSTEM,
    lamports: 10_000_000_000n,
    executable: false,
    data: new Uint8Array(),
  });
  pullWsolOf = {} as typeof pullWsolOf;
  for (const name of ["alice", "bob"] as const) {
    const a = await findPullAccounts({
      owner: keys[name].address,
      ...tokens[name],
    });
    pullWsolOf[name] = a.pullWsol;
    addresses.push(
      tokens[name].mint,
      tokens[name].pool,
      a.pullKeys,
      a.tokenState,
      a.saleVault,
      a.position
    );
  }
  context = (wallet) => ({
    payer: payerKey.address,
    member: wallet,
    // withdraw_all, after the passkey check (the tip may follow it).
    focus: 1,
    caps: {
      computeUnitLimit: CU_CAP,
      loadedAccountsDataSizeLimit: LOADED_CAP,
      priorityFee: Number(PRIORITY_CAP),
      heapSize: 256 * 1024,
    },
    pool: { addresses, programs },
  });
});

// ---------------------------------------------------------------- the statement

const no = (why: string): Verdict => ({ allowed: false, why });
type Role = "WS" | "W" | "R";

/** withdraw_all's accounts and their roles (the program's IDL), for `owner`'s token. */
async function withdrawAllAccounts(
  owner: Address,
  token: { mint: Address; pool: Address }
): Promise<Array<[Address, Role]>> {
  const a = await findPullAccounts({ owner, ...token });
  return [
    [payerKey.address, "WS"],
    [owner, "WS"],
    [a.global, "R"],
    [a.pullKeys, "W"],
    [a.tokenState, "R"],
    [a.launchRecord, "W"],
    [token.mint, "R"],
    [WSOL, "R"],
    [a.tokenVault, "W"],
    [a.saleVault, "W"],
    [a.pullWsol, "W"],
    [a.benchFees, "W"],
    [a.poolAuthority, "R"],
    [token.pool, "W"],
    [a.position, "W"],
    [a.positionNftAccount, "R"],
    [a.dammTokenAVault, "W"],
    [a.dammTokenBVault, "W"],
    [TOKEN_PROGRAM, "R"],
    [SYSTEM, "R"],
    [a.dammEventAuthority, "R"],
    [DAMM_V2_PROGRAM_ADDRESS, "R"],
    [SYSVAR_INSTRUCTIONS, "R"],
  ];
}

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
 * What the relay may sign for `owner`, whose live token is `token`: a
 * version 1 transaction a cluster can take, paid by the owner's wallet (the
 * token's owner pays their pull), its budget set and within the pull's caps
 * and nothing else in its config; exactly the passkey check (secp256r1, no
 * accounts, one signature), `withdraw_all` of Bench's program for this owner
 * and token (its data its discriminator and one approval, read in full; its
 * accounts and their roles exactly the IDL's, Bench's payer its payer) and,
 * exactly where pulls go through Jito, after it the tip: a transfer of 1,000
 * to 1,000,000 lamports from the owner's wallet to one of Jito's tip
 * accounts, naming Jito's marker read-only; no other account; signers
 * exactly the payer and the wallet; writable exactly what those instructions
 * write; Bench's payer's slot empty; the wallet's signature valid. So Bench's
 * payer is named by `withdraw_all` alone, as its payer.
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
  if (!sameBytes(pull.data.subarray(0, 8), anchorDiscriminator("withdraw_all")))
    return no("not withdraw_all");
  if (readApproval(pull.data, 8) !== pull.data.length)
    return no("withdraw_all data");
  const want = accountsOf[name];
  if (pull.accounts.length !== want.length) return no("withdraw_all accounts");
  for (const [i, [account, role]] of want.entries()) {
    if (accounts[pull.accounts[i]] !== account)
      return no("withdraw_all accounts");
    if (roleOf(pull.accounts[i]) !== role) return no("withdraw_all roles");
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
 * What the simulated pull does to Bench's payer's lamports, and whether the
 * node gives every account's balances (Agave) or only the payer's after
 * (Surfpool). By default the payer ends where it began, as the program has
 * it, with the node's balances.
 */
type Simulated = { payerMoves: bigint; nodeBalances: boolean };

function bench(
  tip: boolean,
  simulated: Simulated = { payerMoves: 0n, nodeBalances: true }
) {
  const payer = recordingSigner(payerKey);
  const seen = { simulated: [] as string[], submitted: [] as PullSubmission[] };
  const lamportsOf = (address: Address) =>
    chain.accounts.get(address)?.lamports ?? 0n;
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
      simulate: async (wire, benchPayer) => {
        seen.simulated.push(wire);
        const accounts = messageAccounts(wire);
        const before = accounts.map(lamportsOf);
        const moved = (account: Address) =>
          account === benchPayer ? simulated.payerMoves : 0n;
        return {
          err: null,
          logs: [],
          balances: simulated.nodeBalances
            ? {
                before,
                // A pull closes its wrapped-SOL account.
                after: accounts.map((account, i) =>
                  account === pullWsolOf.alice || account === pullWsolOf.bob
                    ? 0n
                    : before[i] + moved(account)
                ),
              }
            : null,
          benchPayerAfter: lamportsOf(benchPayer) + moved(benchPayer),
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
        { memberId: ID[name], transaction: getBase64Decoder().decode(wire) },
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
/** The client data's formats; now and then raw client data long enough to take the pull past 4,096 bytes. */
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
      computeUnitLimit: fc.integer({ min: 1, max: CU_CAP }),
      loaded: fc.integer({ min: 1, max: LOADED_CAP }),
      // Bench's pages set no priority fee, and the relay takes none (decided
      // 2026-11-13); the budget changes try them.
      priorityFee: fc.constant(undefined),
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
type PullOfTheirs =
  typeof pullOfTheirs extends fc.Arbitrary<infer T> ? T : never;

/** A passkey check of one signature, its parts inside it. */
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
      data: getWithdrawAllInstructionDataEncoder().encode({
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
          ...(input.priorityFee === undefined
            ? {}
            : { priorityFeeLamports: input.priorityFee }),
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

const survey = createSurvey("pull relay");
afterAll(() => survey.print());

/**
 * One case: an owner's pull, then `change`, then signed again by the owner
 * (or not). The relay must do exactly what the statement says. Returns what
 * went wrong, or null.
 */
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
  const { deps, payer, seen } = bench(input.tip);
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

describe("the pull relay, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `an owner's pull, then ${kind}, signed again: Bench signs and submits exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(
            pullOfTheirs,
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
    "an owner's pull, changed in any way and not signed again: the member's signature no longer matches, so nothing changed may be signed",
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
    "the owner's own pull, with or without the tip, is relayed (the statement's own check)",
    async () => {
      await fc.assert(
        fc.asyncProperty(pulls(fc.constant<Odd>("nothing")), async (input) => {
          const wire = await build(input);
          const verdict = await allowed(wire, input.owner, input.tip);
          const { deps } = bench(input.tip);
          expect((await send(input.owner, wire, deps)).kind).toBe(
            verdict.allowed ? "accepted" : "refused"
          );
          // Only raw client data too long for a transaction makes one too large.
          expect(verdict.allowed || verdict.why === "too large").toBe(true);
        }),
        propertyOptions(30)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the owner's pull, whatever its simulation shows of Bench's payer: relayed exactly when the payer ends where it began, but for what a gift lying at the wrapped-SOL address spared it lending",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          pulls(fc.constant<Odd>("nothing")),
          fc.record({
            nodeBalances: fc.boolean(),
            lying: fc.oneof(
              { weight: 2, arbitrary: fc.constant(0n) },
              {
                weight: 1,
                arbitrary: fc.bigInt({ min: 1n, max: 3n * WSOL_RENT }),
              },
              {
                weight: 1,
                arbitrary: fc.constantFrom(
                  650_240n,
                  WSOL_RENT - 1n,
                  WSOL_RENT,
                  WSOL_RENT + 1n
                ),
              }
            ),
            moves: fc.oneof(
              {
                weight: 3,
                arbitrary: fc.constant("as the program does" as const),
              },
              {
                weight: 2,
                arbitrary: fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n }),
              },
              {
                weight: 2,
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
            // What lies at the owner's wrapped-SOL address, sent by anyone.
            const wsol = pullWsolOf[input.owner];
            if (sim.lying > 0n)
              chain.set({
                address: wsol,
                owner: SYSTEM,
                lamports: sim.lying,
                executable: false,
                data: new Uint8Array(),
              });
            else chain.accounts.delete(wsol);
            // Anchor creates the account with what lies there: Bench's payer
            // lends the rest of the rent, and the program pays it all back.
            const spared = sim.lying < WSOL_RENT ? sim.lying : WSOL_RENT;
            const moves =
              sim.moves === "as the program does" ? spared : sim.moves;
            const wire = await build(input);
            const shape = await allowed(wire, input.owner, input.tip);
            const { deps, payer, seen } = bench(input.tip, {
              payerMoves: moves,
              nodeBalances: sim.nodeBalances,
            });
            const outcome = await send(input.owner, wire, deps);
            const report = `${input.owner} tip=${input.tip} lying=${sim.lying} moves=${moves} nodeBalances=${sim.nodeBalances} → shape: ${shape.allowed ? "allowed" : shape.why}; relay: ${describeOutcome(outcome)}`;
            if (!shape.allowed) {
              // Too large to be a transaction: refused before the simulation.
              const wrong = judge(shape, outcome, {
                signed: payer.signed.length,
                simulated: seen.simulated.length,
                sent: seen.submitted.length,
              });
              if (wrong) throw new Error(`${wrong}: ${report}`);
              return;
            }
            if (moves === spared) {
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
            // Refused after the simulation it needed, before anything was
            // signed or sent, with the relay's own code.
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
        propertyOptions(60)
      );
      chain.accounts.delete(pullWsolOf.alice);
      chain.accounts.delete(pullWsolOf.bob);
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
