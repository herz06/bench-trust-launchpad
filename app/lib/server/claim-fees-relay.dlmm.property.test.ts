import "./test-env";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  type Address,
  type Blockhash,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { BENCH_PROGRAM_ADDRESS, findBenchFeesPda } from "../../generated/bench";
import { buildClaimFeesTransactionFor } from "../amm/fees";
import {
  findDlmmTokenAccounts,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import {
  CLAIM_ACCOUNTS,
  expectedAccounts,
  type Role,
} from "../dlmm/test-instructions";
import { propertyOptions } from "../property-testing";
import {
  anchorDiscriminator,
  createSurvey,
  describeOutcome,
  judge,
  outcomeOf,
  PROPERTY_TIMEOUT_MS,
  recordingSigner,
  remembered,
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
  bytesOf,
  encodeV1,
  encodeV1Message,
  parseV1,
  resign,
  resignLoosely,
  sameBytes,
  type TestKey,
  type V1,
} from "../testing/v1-wire";
import {
  ClaimFeesError,
  relayClaimFees,
  type ClaimFeesDependencies,
} from "./claim-fees-relay";
import { liveDlmmToken, recordedAccounts } from "./test-dlmm-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  type FakeChain,
} from "./test-token-chain";

/**
 * The fee claim's relay for a token on DLMM Pro against an independent
 * statement of what it allows (claim-fees-relay.property.test.ts is DAMM
 * v2's): `dlmm_claim_fees` alone with its 26 accounts and their roles as the
 * program's interface has them (app/lib/dlmm/test-instructions.ts, written
 * by hand, derived from raw seeds), Bench's payer paying, DLMM Pro's budget
 * and no priority fee, written with the statement's own writer
 * (testing/v1-wire.ts), not with Bench's builder. The tokens' pools are the
 * states the real program recorded (dlmm.vectors.json): alice's from a
 * recorded claim, bob's from a recorded trade.
 */

const SOL = 1_000_000_000n;
const SYSTEM = address("11111111111111111111111111111111");
const CLAIM_CU = 150_000;
const CLAIM_LOADED = 8 * 1024 * 1024;
const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));

type Name = "alice" | "bob";
const ID: Record<Name, string> = {
  alice: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a31",
  bob: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a32",
};

/** Each owner's recorded token and the pool state it is read in. */
const RECORDED = {
  alice: {
    token: vectors.tokens.find(
      (token) => token.name === vectors.claims[0].token
    )!,
    state: vectors.claims[0],
  },
  bob: {
    token: vectors.tokens.find((token) => token.name === "thin")!,
    state: [...vectors.trades]
      .reverse()
      .find((trade) => trade.token === "thin" && trade.landed)!,
  },
};

let payerKey: TestKey;
let keys: Record<Name, TestKey>;
let tokens: Record<Name, { mint: Address; pool: DlmmPoolAccounts }>;
/** Each owner's dlmm_claim_fees accounts and roles, from the hand-written list. */
let claimAccounts: Record<Name, Array<[Address, Role]>>;
let chain: FakeChain;
let context: (wallet: Address) => ChangeContext;

function hold(at: Address, lamports: bigint) {
  chain.set({
    address: at,
    owner: SYSTEM,
    lamports,
    executable: false,
    data: new Uint8Array(),
  });
}

beforeAll(async () => {
  payerKey = await testKey(1);
  keys = { alice: await testKey(711), bob: await testKey(712) };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  hold(payerKey.address, SOL);
  const [benchFees] = await findBenchFeesPda();
  hold(benchFees, rentFor(0));
  tokens = {} as typeof tokens;
  claimAccounts = {} as typeof claimAccounts;
  const addresses: Address[] = [
    payerKey.address,
    keys.alice.address,
    keys.bob.address,
  ];
  for (const name of ["alice", "bob"] as const) {
    const owner = keys[name].address;
    const { token, state } = RECORDED[name];
    const mint = address(token.mint);
    await liveDlmmToken(chain, owner, mint, {}, token);
    const pool = await recordedAccounts(token);
    for (const [at, data] of [
      [pool.pool, state.pool],
      [pool.tickArrayLower, state.floorTickArray],
      [pool.tickArrayUpper, state.topTickArray],
      [pool.position, state.position],
    ] as const)
      chain.set({
        address: at,
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: rentFor(bytes(data).length),
        executable: false,
        data: bytes(data),
      });
    // What waits for the owner in the token's SOL vault: every claim pays.
    const { saleVault } = await findDlmmTokenAccounts({ owner, mint });
    hold(saleVault, rentFor(0) + SOL);
    tokens[name] = { mint, pool };
    const want = await expectedAccounts(
      { ...token, mint, owner },
      { payer: payerKey.address, owner },
      BENCH_PROGRAM_ADDRESS
    );
    claimAccounts[name] = CLAIM_ACCOUNTS.map(([account, role]) => [
      want[account],
      role,
    ]);
    addresses.push(...Object.values(want));
  }
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    DLMM_PRO_PROGRAM_ADDRESS,
  ];
  const pool = [...new Set([...addresses, ...programs])];
  context = (wallet) => ({
    payer: payerKey.address,
    member: wallet,
    caps: {
      computeUnitLimit: CLAIM_CU,
      loadedAccountsDataSizeLimit: CLAIM_LOADED,
      priorityFee: 20_000,
      heapSize: 256 * 1024,
    },
    pool: { addresses: pool, programs },
  });
});

// ---------------------------------------------------------------- the statement

/** The order kit gives a message's accounts: fee payer, then signers, writable first, then by address. */
const collate = new Intl.Collator("en", {
  caseFirst: "lower",
  ignorePunctuation: false,
  numeric: false,
  sensitivity: "variant",
  usage: "sort",
}).compare;

/**
 * `name`'s claim on `blockhash`, written from what it is: `dlmm_claim_fees`
 * alone with its 26 accounts and their roles (Bench's program among them,
 * also the instruction's program), Bench's payer paying, the budget every
 * DLMM Pro claim states and no priority fee.
 */
function theClaim(name: Name, blockhash: Uint8Array): Uint8Array {
  const accounts = claimAccounts[name];
  const payer = payerKey.address;
  const pick = (role: Role) => [
    ...new Set(
      accounts.filter(([at, r]) => r === role && at !== payer).map(([at]) => at)
    ),
  ];
  const readonly = [...new Set([...pick("R"), BENCH_PROGRAM_ADDRESS])].sort(
    collate
  );
  const order: Address[] = [
    payer,
    ...pick("WS").sort(collate),
    ...pick("W").sort(collate),
    ...readonly,
  ];
  const tx: Omit<V1, "signatures"> = {
    header: {
      signers: 2,
      readonlySigners: 0,
      readonlyNonSigners: readonly.length,
    },
    configMask: 0b1100,
    config: {
      computeUnitLimit: CLAIM_CU,
      loadedAccountsDataSizeLimit: CLAIM_LOADED,
    },
    lifetime: blockhash,
    accounts: order.map(bytesOf),
    instructions: [
      {
        program: order.indexOf(BENCH_PROGRAM_ADDRESS),
        accounts: accounts.map(([at]) => order.indexOf(at)),
        data: anchorDiscriminator("dlmm_claim_fees"),
      },
    ],
  };
  return encodeV1Message(tx);
}

const no = (why: string): Verdict => ({ allowed: false, why });

/** What the relay may sign for `name`: byte for byte their claim above, on whatever blockhash it names, Bench's payer's slot empty, the owner's signature valid. */
async function allowed(wire: Uint8Array, name: Name): Promise<Verdict> {
  if (wire.length > 4096) return no("too large");
  const parsed = parseV1(wire);
  if (!parsed.ok) return no(parsed.why);
  const message = wire.subarray(0, parsed.messageLength);
  if (!sameBytes(message, theClaim(name, parsed.tx.lifetime)))
    return no("not the claim");
  const accounts = addressesOf(parsed.tx);
  const owner = keys[name].address;
  if (parsed.tx.signatures[0].some((byte) => byte !== 0))
    return no("Bench's payer's slot filled");
  if (
    !(await signedBy(
      owner,
      parsed.tx.signatures[accounts.indexOf(owner)],
      message
    ))
  )
    return no("the wallet's signature");
  return { allowed: true, why: "claim" };
}

// ---------------------------------------------------------------- the relay

function bench() {
  const payer = recordingSigner(payerKey);
  const seen = { simulated: [] as string[], sent: [] as string[] };
  const deps: ClaimFeesDependencies = {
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
      latestBlockhash: async () => ({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 1_000n,
      }),
      simulate: async (wire) => {
        seen.simulated.push(wire);
        return { err: null, logs: [] };
      },
      send: async (wire) => {
        seen.sent.push(wire);
      },
      confirm: async () => ({ err: null }),
    },
  };
  return { deps, payer, seen };
}

const send = (name: Name, wire: Uint8Array, deps: ClaimFeesDependencies) =>
  outcomeOf(
    () =>
      relayClaimFees({ id: ID[name] }, getBase64Decoder().decode(wire), deps),
    (error): error is ClaimFeesError => error instanceof ClaimFeesError
  );

// ---------------------------------------------------------------- the owner's claim, as prepare builds it

const claimOfTheirs = fc.record({
  owner: fc.constantFrom<Name>("alice", "bob"),
  blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
});
type ClaimOfTheirs =
  typeof claimOfTheirs extends fc.Arbitrary<infer T> ? T : never;

/** Each owner's claim as Bench builds it, on a blockhash of zeros: built once. */
const template = remembered(async (name: Name) => {
  const transaction = await buildClaimFeesTransactionFor({
    benchPayer: payerKey.address,
    owner: keys[name].address,
    venue: {
      amm: "dlmm",
      mint: tokens[name].mint,
      pool: tokens[name].pool.pool,
    },
    dlmm: tokens[name].pool,
    lifetime: {
      blockhash: addressAt(new Uint8Array(32)) as string as Blockhash,
      lastValidBlockHeight: 1_000n,
    },
  });
  const parsed = parseV1(
    Uint8Array.from(
      getBase64Encoder().encode(getBase64EncodedWireTransaction(transaction))
    )
  );
  if (!parsed.ok)
    throw new Error(`kit wrote what v1-wire can't read: ${parsed.why}`);
  return parsed.tx;
});

async function build(input: ClaimOfTheirs): Promise<Uint8Array> {
  const tx = await template(input.owner);
  return encodeV1(
    await resign({ ...tx, lifetime: input.blockhash }, [keys[input.owner]])
  );
}

// ---------------------------------------------------------------- the properties

const survey = createSurvey("claim relay, DLMM Pro");
afterAll(() => survey.print());

async function oneCase(
  input: ClaimOfTheirs,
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
  const verdict = await allowed(wire, input.owner);
  survey.count(verdict.allowed ? `allowed ${verdict.why}` : verdict.why);
  const { deps, payer, seen } = bench();
  const outcome = await send(input.owner, wire, deps);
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
  const report = `${wrong}: ${input.owner} ${describeChange(change)} signAgain=${signAgain} → statement: ${verdict.allowed ? "allowed" : `refused (${verdict.why})`}; relay: ${describeOutcome(outcome)}`;
  survey.note(
    `${wrong} | ${change.kind} | ${verdict.why} | ${outcome.kind === "refused" ? outcome.code : outcome.kind}`,
    report
  );
  return SURVEY ? null : report;
}

const RUNS_PER_KIND = 6;

describe("the claim relay for a token on DLMM Pro, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `an owner's claim, then ${kind}, signed again: Bench signs and sends exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(claimOfTheirs, arbitrary, async (input, change) => {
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
    "an owner's claim, changed in any way and not signed again: nothing changed may be signed",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          claimOfTheirs,
          changeArbitrary({ signatureSlot: 30 }),
          async (input, change) => {
            const wrong = await oneCase(input, change, false);
            if (wrong) throw new Error(wrong);
          }
        ),
        propertyOptions(50)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the statement's claim is Bench's own, byte for byte (its writer checked against the builder)",
    async () => {
      await fc.assert(
        fc.asyncProperty(claimOfTheirs, async (input) => {
          const wire = await build(input);
          expect(await allowed(wire, input.owner)).toEqual({
            allowed: true,
            why: "claim",
          });
          const { deps } = bench();
          expect((await send(input.owner, wire, deps)).kind).toBe("accepted");
        }),
        propertyOptions(10)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});
