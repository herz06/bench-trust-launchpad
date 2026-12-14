import "./test-env";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  address,
  getAddressDecoder,
  getBase64Decoder,
  getBase64Encoder,
  getBase64EncodedWireTransaction,
  type Address,
  type Blockhash,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalEncoder,
  getPullKeysEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
} from "../../generated/bench";
import { decodeV1Message, decodeWireTransaction } from "../chain/v1-message";
import { buildCloseSaleTransaction } from "../close-sale/transactions";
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
  CloseSaleError,
  relayCloseSale,
  type CloseSaleDependencies,
} from "./close-sale-relay";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

/**
 * The close relay against an independent statement of what it allows
 * (docs/creator-withdrawal-model.md, Closing the trusted sale and Launch
 * reliability 1; ../close-sale/transactions.ts). A signed-in owner takes a
 * close on a recent blockhash, changes it in any way the catalogue knows,
 * signs it again with their own wallet (or not), and sends it. The statement
 * builds the one close Bench takes with its own writer (testing/v1-wire.ts),
 * not with Bench's builder.
 */

const NOW = 1_800_000_000n;
const SOL = 1_000_000_000n;
const URI = `https://arweave.net/${"D".repeat(43)}`;
const SYSTEM = address("11111111111111111111111111111111");
const RECENT_BLOCKHASHES = address(
  "SysvarRecentB1ockHashes11111111111111111111"
);
const INSTRUCTIONS_SYSVAR = address(
  "Sysvar1nstructions1111111111111111111111111"
);
/**
 * The budget every close states: 30,000 compute units, 12 MiB of account
 * data, and since 2026-11-30 the close's fixed priority fee, 100,000
 * lamports in all, which Bench pays.
 */
const CLOSE_CU = 30_000;
const CLOSE_LOADED = 12 * 1024 * 1024;
const CLOSE_PRIORITY_FEE = 100_000n;

type Name = "owner" | "other";
const ID: Record<Name, string> = {
  owner: "11111111-1111-4111-8111-111111111111",
  other: "22222222-2222-4222-8222-222222222222",
};

let payerKey: TestKey;
let keys: Record<Name, TestKey>;
let chain: FakeChain;
let context: (wallet: Address) => ChangeContext;

/** Recent blockhashes: the first three can still land, the last has run out. */
const BLOCKHASHES = [201, 202, 203, 250].map((seed) =>
  new Uint8Array(32).fill(seed)
);
const VALID = new Set<string>(
  BLOCKHASHES.slice(0, 3).map((bytes) => getAddressDecoder().decode(bytes))
);

beforeAll(async () => {
  payerKey = await testKey(1);
  keys = { owner: await testKey(501), other: await testKey(502) };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  const [globalAddress] = await findGlobalPda();
  const global = chain.accounts.get(globalAddress)!;
  chain.set({
    ...global,
    data: Uint8Array.from(
      getGlobalEncoder().encode({
        ...getGlobalDecoder().decode(global.data),
        launchesOpen: true,
      })
    ),
  });
  chain.set({
    address: payerKey.address,
    owner: SYSTEM,
    lamports: SOL,
    executable: false,
    data: new Uint8Array(),
  });
  for (const [name, seed, number] of [
    ["owner", 601, 51],
    ["other", 602, 52],
  ] as const) {
    const wallet = keys[name].address;
    await writeToken(chain, {
      owner: wallet,
      mint: (await testKey(seed)).address,
      number,
      uri: URI,
    });
    const [state] = await findTokenStatePda({ owner: wallet });
    const account = chain.accounts.get(state)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getTokenStateEncoder().encode({
          ...getTokenStateDecoder().decode(account.data),
          presaleTotal: 5n * SOL,
          depositors: 2,
        })
      ),
    });
    const [pullKeys, bump] = await findPullKeysPda({ owner: wallet });
    chain.set({
      address: pullKeys,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(223),
      executable: false,
      data: Uint8Array.from(
        getPullKeysEncoder().encode({
          owner: wallet,
          keys: [
            new Uint8Array(33).fill(2),
            new Uint8Array(33),
            new Uint8Array(33),
            new Uint8Array(33),
          ],
          keyCount: 1,
          counter: 0n,
          recoveryKey: new Uint8Array(33),
          recoveryStartedAt: 0n,
          bump,
        })
      ),
    });
  }
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
  ];
  const addresses: Address[] = [
    payerKey.address,
    keys.owner.address,
    keys.other.address,
    globalAddress,
    // What a durable nonce's advance would name.
    RECENT_BLOCKHASHES,
    (await testKey(777)).address,
    ...programs,
  ];
  for (const name of ["owner", "other"] as const) {
    addresses.push((await findTokenStatePda({ owner: keys[name].address }))[0]);
    addresses.push((await findPullKeysPda({ owner: keys[name].address }))[0]);
  }
  context = (wallet) => ({
    payer: payerKey.address,
    member: wallet,
    caps: {
      computeUnitLimit: CLOSE_CU,
      loadedAccountsDataSizeLimit: CLOSE_LOADED,
      // The fee's "edge" is then the close's own fee, which is no change.
      priorityFee: Number(CLOSE_PRIORITY_FEE),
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

/** An owner's accounts a close names, worked out once per owner. */
const accountsOf = remembered(async (owner: Address) => ({
  global: (await findGlobalPda())[0],
  tokenState: (await findTokenStatePda({ owner }))[0],
  pullKeys: (await findPullKeysPda({ owner }))[0],
}));

/**
 * The close Bench takes from `owner` on `blockhash`, written from what it
 * is: close_sale(owner signing, global, the owner's token state writable,
 * their pull keys, the Instructions sysvar) and nothing else, Bench's payer
 * paying, the budget every close states.
 */
async function theClose(
  owner: Address,
  blockhash: Uint8Array
): Promise<Uint8Array> {
  const payer = payerKey.address;
  const { global, tokenState, pullKeys } = await accountsOf(owner);
  const readonly = [
    global,
    pullKeys,
    INSTRUCTIONS_SYSVAR,
    BENCH_PROGRAM_ADDRESS,
  ].sort(collate);
  const order: Address[] = [payer, owner, tokenState, ...readonly];
  const at = (account: Address) => order.indexOf(account);
  const tx: Omit<V1, "signatures"> = {
    header: { signers: 2, readonlySigners: 1, readonlyNonSigners: 4 },
    // Both of the priority fee's bits, and the two limits'.
    configMask: 0b1111,
    config: {
      priorityFee: CLOSE_PRIORITY_FEE,
      computeUnitLimit: CLOSE_CU,
      loadedAccountsDataSizeLimit: CLOSE_LOADED,
    },
    lifetime: blockhash,
    accounts: order.map(bytesOf),
    instructions: [
      {
        program: at(BENCH_PROGRAM_ADDRESS),
        accounts: [
          at(owner),
          at(global),
          at(tokenState),
          at(pullKeys),
          at(INSTRUCTIONS_SYSVAR),
        ],
        data: anchorDiscriminator("close_sale"),
      },
    ],
  };
  return encodeV1Message(tx);
}

const no = (why: string): Verdict => ({ allowed: false, why });

/**
 * What the relay may sign for `owner`: byte for byte the close above, on a
 * blockhash that can still land, with Bench's payer's slot empty and the
 * owner's signature valid. The world's sales are all open, hold deposits,
 * and have a pull key; launches are open and the payer is funded.
 */
async function allowed(wire: Uint8Array, owner: Address): Promise<Verdict> {
  if (wire.length > 4096) return no("too large");
  const parsed = parseV1(wire);
  if (!parsed.ok) return no(parsed.why);
  const message = wire.subarray(0, parsed.messageLength);
  let close = false;
  for (const blockhash of BLOCKHASHES.slice(0, 3))
    if (sameBytes(message, await theClose(owner, blockhash))) close = true;
  if (!close) return no("not the close");
  const accounts = addressesOf(parsed.tx);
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
  return { allowed: true, why: "close" };
}

// ---------------------------------------------------------------- the relay

/** Bench's side: the payer, the RPC, the sender (a close lands as soon as it is sent) and the launch record what reaches them. */
function bench() {
  const payer = recordingSigner(payerKey);
  const seen = { simulated: [] as string[], sent: [] as string[], launched: 0 };
  const deps: CloseSaleDependencies = {
    accounts: chain.reader,
    memberWallet: async (id) =>
      id === ID.owner
        ? keys.owner.address
        : id === ID.other
          ? keys.other.address
          : null,
    allow: () => true,
    benchPayer: payer,
    rpc: {
      latestBlockhash: async () => ({
        blockhash: getAddressDecoder().decode(BLOCKHASHES[0]),
        lastValidBlockHeight: 1_000n,
      }),
      // As a node simulates: a close on a blockhash it doesn't know fails
      // with BlockhashNotFound, whatever else it holds.
      simulate: async (wire) => {
        seen.simulated.push(wire);
        const refuse = (message: string) => new Error(message);
        const { lifetimeToken } = decodeV1Message(
          decodeWireTransaction(wire, refuse),
          refuse
        );
        return VALID.has(lifetimeToken)
          ? { err: null, logs: [] }
          : { err: "BlockhashNotFound", logs: [] };
      },
      // The chain at height 1,000: past the run-out blockhash's last valid
      // height (`lastValidOf`), within the others'.
      chainHeight: async () => ({ blockHeight: 1_000n, slot: 5_001_000n }),
      // A close signed here never landed.
      signatureStatus: async () => null,
    },
    sender: {
      submit: async ({ wire }) => {
        seen.sent.push(wire);
        return { status: "landed" };
      },
    },
    launch: async () => {
      seen.launched += 1;
      return "launched";
    },
    now: () => NOW,
    timing: { launchWaitMs: 5_000 },
  };
  return { deps, payer, seen };
}

/**
 * The last valid block height prepare answers with a close on the
 * blockhash of `index` (BLOCKHASHES), which the owner's browser hands back:
 * the run-out one's is below the chain's height of 1,000.
 */
const lastValidOf = (index: number): bigint => (index < 3 ? 2_000n : 500n);

/**
 * `judge`, where the relay may also hold a close back: answered "pending",
 * nothing of Bench's signed or sent, and the browser asks again. That is the
 * answer for a close whose blockhash its node doesn't know and whose last
 * valid height the chain isn't past (node behind). For the statement it
 * isn't accepted: it is wrong only after a signature or a send, or for a
 * close the statement allows.
 */
function judgeClose(
  verdict: Verdict,
  outcome: Awaited<ReturnType<typeof send>>,
  touched: { signed: number; simulated: number; sent: number }
): string | null {
  if (
    outcome.kind === "accepted" &&
    outcome.value.status === "pending" &&
    !outcome.value.signature
  ) {
    if (touched.signed || touched.sent)
      return "held back after something was signed or sent";
    return verdict.allowed ? "held back what is allowed" : null;
  }
  return judge(verdict, outcome, touched);
}

const send = (
  name: Name,
  wire: Uint8Array,
  deps: CloseSaleDependencies,
  blockhash: number
) =>
  outcomeOf(
    () =>
      relayCloseSale(
        { id: ID[name] },
        getBase64Decoder().decode(wire),
        deps,
        lastValidOf(blockhash)
      ),
    (error): error is CloseSaleError => error instanceof CloseSaleError
  );

// ---------------------------------------------------------------- the owner's close, as prepare builds it

/**
 * What may vary: whose close, and the blockhash it is signed for. Now and
 * then one that has run out.
 */
const closeOfTheirs = fc.record({
  owner: fc.constantFrom<Name>("owner", "other"),
  blockhash: fc.oneof(
    { weight: 9, arbitrary: fc.nat({ max: 2 }) },
    { weight: 1, arbitrary: fc.constant(3) }
  ),
});
type CloseOfTheirs =
  typeof closeOfTheirs extends fc.Arbitrary<infer T> ? T : never;

/** The close prepare hands the owner, signed in their browser. */
const build = remembered(async function build(
  input: CloseOfTheirs
): Promise<Uint8Array> {
  const transaction = await buildCloseSaleTransaction({
    benchPayer: payerKey.address,
    owner: keys[input.owner].address,
    lifetime: {
      blockhash: getAddressDecoder().decode(
        BLOCKHASHES[input.blockhash]
      ) as string as Blockhash,
      lastValidBlockHeight: 0n,
    },
    config: {
      computeUnitLimit: CLOSE_CU,
      loadedAccountsDataSizeLimit: CLOSE_LOADED,
      priorityFeeLamports: CLOSE_PRIORITY_FEE,
    },
  });
  const parsed = parseV1(
    Uint8Array.from(
      getBase64Encoder().encode(getBase64EncodedWireTransaction(transaction))
    )
  );
  if (!parsed.ok)
    throw new Error(`kit wrote what v1-wire can't read: ${parsed.why}`);
  return encodeV1(await resign(parsed.tx, [keys[input.owner]]));
});

// ---------------------------------------------------------------- the properties

const survey = createSurvey("close relay");
afterAll(() => survey.print());

/**
 * One case: an owner's close, then `change`, then signed again by the owner
 * (or not). The relay must do exactly what the statement says. Returns what
 * went wrong, or null.
 */
async function oneCase(
  input: CloseOfTheirs,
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
  const verdict = await allowed(wire, owner.address);
  survey.count(verdict.allowed ? `allowed ${verdict.why}` : verdict.why);
  const { deps, payer, seen } = bench();
  const outcome = await send(input.owner, wire, deps, input.blockhash);
  const wrong =
    judgeClose(verdict, outcome, {
      signed: payer.signed.length,
      simulated: seen.simulated.length,
      sent: seen.sent.length,
    }) ??
    (outcome.kind === "accepted" && verdict.allowed
      ? await sentAsSigned(seen.sent.slice(0, 1), wire, payerKey.address)
      : null);
  if (!wrong) return null;
  const report = `${wrong}: ${input.owner} blockhash ${input.blockhash} ${describeChange(change)} signAgain=${signAgain} → statement: ${verdict.allowed ? "allowed" : `refused (${verdict.why})`}; relay: ${describeOutcome(outcome)}`;
  survey.note(
    `${wrong} | ${change.kind} | ${verdict.why} | ${outcome.kind === "refused" ? outcome.code : outcome.kind}`,
    report
  );
  return SURVEY ? null : report;
}

/** Cases of each kind of change, by default: 48 cases of change, 720 in all. */
const RUNS_PER_KIND = 15;

describe("the close relay, against what it may sign", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `an owner's close, then ${kind}, signed again: Bench signs and sends exactly what the statement allows`,
      async () => {
        await fc.assert(
          fc.asyncProperty(
            closeOfTheirs,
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
    "an owner's close, changed in any way and not signed again: the member's signature no longer matches, so nothing changed may be signed",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          closeOfTheirs,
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
    "the statement's close is Bench's own, byte for byte (its writer checked against the builder)",
    async () => {
      await fc.assert(
        fc.asyncProperty(closeOfTheirs, async (input) => {
          const wire = await build({
            ...input,
            blockhash: input.blockhash % 3,
          });
          expect(await allowed(wire, keys[input.owner].address)).toEqual({
            allowed: true,
            why: "close",
          });
          const { deps } = bench();
          expect(
            (await send(input.owner, wire, deps, input.blockhash % 3)).kind
          ).toBe("accepted");
        }),
        propertyOptions(6)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "whatever an owner signs, unchanged: whose close, on which blockhash; relayed exactly when the statement allows",
    async () => {
      await fc.assert(
        fc.asyncProperty(closeOfTheirs, async (input) => {
          const wrong = await oneCase(input, { kind: "none" }, true);
          if (wrong) throw new Error(wrong);
        }),
        propertyOptions(60)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});
