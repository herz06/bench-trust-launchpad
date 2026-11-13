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
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { poolData, positionData } from "../claim-fees/test-accounts";
import { buildClaimFeesTransaction } from "../claim-fees/transactions";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
} from "../launch-addresses";
import { propertyOptions } from "../property-testing";
import { findPullAccounts } from "../pull/accounts";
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
import { CONFIG, liveToken } from "./test-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  type FakeChain,
} from "./test-token-chain";

/**
 * The fee claim's relay against an independent statement of what it allows
 * (docs/creator-withdrawal-model.md, Requirement 5; ../claim-fees/
 * transactions.ts). A signed-in owner takes their claim as prepare builds
 * it, changes it in any way the catalogue knows, signs it again with their
 * own wallet (or not), and sends it. The statement writes the one claim Bench
 * takes with its own writer (testing/v1-wire.ts), not with Bench's builder.
 */

const SOL = 1_000_000_000n;
const FEES = 12_000_001n;
const SYSTEM = address("11111111111111111111111111111111");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const WSOL = address("So11111111111111111111111111111111111111112");
const CLAIM_CU = 120_000;
const CLAIM_LOADED = 8 * 1024 * 1024;

type Name = "alice" | "bob";
const ID: Record<Name, string> = {
  alice: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a21",
  bob: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a22",
};

let payerKey: TestKey;
let keys: Record<Name, TestKey>;
let tokens: Record<Name, { mint: Address; pool: Address }>;
/** Each owner's claim_fees accounts and roles (the program's IDL), worked out once. */
let claimAccounts: Record<Name, Array<[Address, "WS" | "W" | "R"]>>;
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
  keys = { alice: await testKey(701), bob: await testKey(702) };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  hold(payerKey.address, SOL);
  tokens = {} as typeof tokens;
  claimAccounts = {} as typeof claimAccounts;
  const addresses: Address[] = [
    payerKey.address,
    keys.alice.address,
    keys.bob.address,
    WSOL,
  ];
  for (const [name, seed] of [
    ["alice", 801],
    ["bob", 802],
  ] as const) {
    const owner = keys[name].address;
    const mint = (await testKey(seed)).address;
    const { pool } = await findLaunchAddresses({ mint, dammConfig: CONFIG });
    await liveToken(chain, owner, mint, pool);
    const a = await findPullAccounts({ owner, mint, pool });
    for (const [at, data] of [
      [pool, poolData(0n)],
      [a.position, positionData({ pool, pending: FEES })],
    ] as const)
      chain.set({
        address: at,
        owner: DAMM_V2_PROGRAM_ADDRESS,
        lamports: rentFor(data.length - 8),
        executable: false,
        data,
      });
    hold(a.saleVault, rentFor(0));
    hold(a.benchFees, rentFor(0));
    tokens[name] = { mint, pool };
    claimAccounts[name] = [
      [payerKey.address, "WS"],
      [owner, "WS"],
      [a.tokenState, "R"],
      [a.launchRecord, "R"],
      [mint, "R"],
      [WSOL, "R"],
      [a.tokenVault, "W"],
      [a.saleVault, "W"],
      [a.pullWsol, "W"],
      [a.benchFees, "W"],
      [a.poolAuthority, "R"],
      [pool, "R"],
      [a.position, "W"],
      [a.positionNftAccount, "R"],
      [a.dammTokenAVault, "W"],
      [a.dammTokenBVault, "W"],
      [TOKEN_PROGRAM, "R"],
      [SYSTEM, "R"],
      [a.dammEventAuthority, "R"],
      [DAMM_V2_PROGRAM_ADDRESS, "R"],
    ];
    addresses.push(
      mint,
      pool,
      a.position,
      a.saleVault,
      a.tokenState,
      a.pullWsol
    );
  }
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    TOKEN_PROGRAM,
    DAMM_V2_PROGRAM_ADDRESS,
  ];
  addresses.push(...programs);
  context = (wallet) => ({
    payer: payerKey.address,
    member: wallet,
    caps: {
      computeUnitLimit: CLAIM_CU,
      loadedAccountsDataSizeLimit: CLAIM_LOADED,
      priorityFee: 20_000,
      heapSize: 256 * 1024,
    },
    pool: { addresses, programs },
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
 * `name`'s claim on `blockhash`, written from what it is: `claim_fees` alone
 * with its 20 accounts and their roles, Bench's payer paying, the budget
 * every claim states and no priority fee.
 */
function theClaim(name: Name, blockhash: Uint8Array): Uint8Array {
  const accounts = claimAccounts[name];
  const payer = payerKey.address;
  const pick = (role: "WS" | "W" | "R") =>
    accounts
      .filter(([at, r]) => r === role && at !== payer)
      .map(([at]) => at)
      .sort(collate);
  const readonly = [...pick("R"), BENCH_PROGRAM_ADDRESS].sort(collate);
  const order: Address[] = [payer, ...pick("WS"), ...pick("W"), ...readonly];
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
        data: anchorDiscriminator("claim_fees"),
      },
    ],
  };
  return encodeV1Message(tx);
}

const no = (why: string): Verdict => ({ allowed: false, why });

/**
 * What the relay may sign for `name`: byte for byte their claim above, on
 * whatever blockhash it names, with Bench's payer's slot empty and the
 * owner's signature valid. The world's tokens are live and owe fees enough
 * to pay, and the payer is funded.
 */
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
  const transaction = await buildClaimFeesTransaction({
    benchPayer: payerKey.address,
    owner: keys[name].address,
    ...tokens[name],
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

/** The owner's claim on the blockhash prepare named, signed in their browser. */
async function build(input: ClaimOfTheirs): Promise<Uint8Array> {
  const tx = await template(input.owner);
  return encodeV1(
    await resign({ ...tx, lifetime: input.blockhash }, [keys[input.owner]])
  );
}

// ---------------------------------------------------------------- the properties

const survey = createSurvey("claim relay");
afterAll(() => survey.print());

/**
 * One case: an owner's claim, then `change`, then signed again by the owner
 * (or not). The relay must do exactly what the statement says. Returns what
 * went wrong, or null.
 */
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

/** Cases of each kind of change, by default: 48 cases of change, 288 in all (a claim's addresses take a while to work out). */
const RUNS_PER_KIND = 6;

describe("the claim relay, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `an owner's claim, then ${kind}, signed again: Bench signs and sends exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(
            claimOfTheirs,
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
    "an owner's claim, changed in any way and not signed again: the member's signature no longer matches, so nothing changed may be signed",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          claimOfTheirs,
          // Any change, and often one in the signatures alone, which leaves
          // the message as it was: then only the signature check refuses.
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
