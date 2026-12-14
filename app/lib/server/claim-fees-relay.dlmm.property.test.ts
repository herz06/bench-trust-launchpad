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
import { poolOfTokenState } from "../dlmm/test-pools";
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
import { DLMM_OPENED_AT } from "./test-dlmm-claim-fees";
import { liveDlmmToken, recordedAccounts } from "./test-dlmm-pull";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  type FakeChain,
} from "./test-token-chain";

/**
 * The fee claim's relay for a token on DLMM Pro against an independent
 * statement of what it allows: `dlmm_claim_fees` alone with its 26 accounts
 * and their roles as the program's interface has them
 * (app/lib/dlmm/test-instructions.ts, written by hand, derived from raw
 * seeds), Bench's payer paying, DLMM Pro's budget and no priority fee,
 * written with the statement's own writer (testing/v1-wire.ts), not with
 * Bench's builder. The tokens' pools are the states the real program recorded
 * (dlmm.vectors.json): alice's from a recorded claim, bob's from a recorded
 * trade, carol's and dave's from two recorded launches, each marked as opened
 * to everyone by DLMM Pro. A claim of an opened pool is the same instruction
 * with the same accounts, and pays what waits in the token's SOL vault:
 * carol's holds 1 SOL, so hers is allowed as anyone's; nothing waits in
 * dave's, so nothing of his may be signed. Nor may anything of an owner
 * whose wallet isn't a plain wallet any more (app/lib/chain/plain-
 * wallet.ts), whatever waits for them: the program pays a claim into a
 * plain wallet only.
 */

const SOL = 1_000_000_000n;
const SYSTEM = address("11111111111111111111111111111111");
const CLAIM_CU = 150_000;
const CLAIM_LOADED = 32 * 1024 * 1024;
const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));

type Name = "alice" | "bob" | "carol" | "dave";
const NAMES: readonly Name[] = ["alice", "bob", "carol", "dave"];
const ID: Record<Name, string> = {
  alice: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a31",
  bob: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a32",
  carol: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a33",
  dave: "7b0e7a2c-5d3f-4c53-9d0f-0d3a4f6f6a34",
};

/** A recorded launch's token and the pool state it left. */
const launched = (name: string) => ({
  token: vectors.tokens.find((token) => token.name === name)!,
  state: vectors.launches.find((launch) => launch.token === name)!,
});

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
  carol: launched("launch-0"),
  dave: launched("launch-1"),
};

/** The owners whose pool DLMM Pro opened to everyone. */
const OPENED: Record<Name, boolean> = {
  alice: false,
  bob: false,
  carol: true,
  dave: true,
};
/** What waits for each owner in their token's SOL vault, above its rent. */
const WAITING: Record<Name, bigint> = {
  alice: SOL,
  bob: SOL,
  carol: SOL,
  dave: 0n,
};

let payerKey: TestKey;
let keys: Record<Name, TestKey>;
let tokens: Record<Name, { mint: Address; pool: DlmmPoolAccounts }>;
/** Each owner's dlmm_claim_fees accounts and roles, from the hand-written list. */
let claimAccounts: Record<Name, Array<[Address, Role]>>;
let chain: FakeChain;
let context: (wallet: Address) => ChangeContext;
/**
 * The owner whose wallet a signature of its key changed, for the property
 * that runs it: handed to another program, given data, or made a nonce
 * account. Null for every other property: the owners' wallets are plain.
 */
let notPlain: Name | null = null;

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
  keys = {
    alice: await testKey(711),
    bob: await testKey(712),
    carol: await testKey(713),
    dave: await testKey(714),
  };
  chain = createFakeChain();
  await deployPrograms(chain, { benchPayer: payerKey.address });
  hold(payerKey.address, SOL);
  const [benchFees] = await findBenchFeesPda();
  hold(benchFees, rentFor(0));
  tokens = {} as typeof tokens;
  claimAccounts = {} as typeof claimAccounts;
  const addresses: Address[] = [
    payerKey.address,
    ...NAMES.map((name) => keys[name].address),
  ];
  for (const name of NAMES) {
    const owner = keys[name].address;
    const { token, state } = RECORDED[name];
    const mint = address(token.mint);
    await liveDlmmToken(chain, owner, mint, {}, token);
    const pool = await recordedAccounts(token);
    const { tokenState } = await findDlmmTokenAccounts({ owner, mint });
    const poolData = poolOfTokenState(bytes(state.pool), tokenState);
    // DLMM Pro's mark that the access rule's target was reached.
    if (OPENED[name]) poolData[DLMM_OPENED_AT] = 1;
    for (const [at, data] of [
      [pool.pool, poolData],
      [pool.tickArrayLower, bytes(state.floorTickArray)],
      [pool.tickArrayUpper, bytes(state.topTickArray)],
      [pool.position, bytes(state.position)],
    ] as const)
      chain.set({
        address: at,
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: rentFor(data.length),
        executable: false,
        data,
      });
    // What waits for the owner in the token's SOL vault: every claim but
    // dave's pays.
    const { saleVault } = await findDlmmTokenAccounts({ owner, mint });
    hold(saleVault, rentFor(0) + WAITING[name]);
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

/**
 * What the relay may sign for `name`: byte for byte their claim above, on
 * whatever blockhash it names, Bench's payer's slot empty, the owner's
 * signature valid. Nothing at all where the owner's wallet isn't plain any
 * more, nor where the owner's pool was opened and nothing waits for them:
 * the program would pay neither.
 */
async function allowed(wire: Uint8Array, name: Name): Promise<Verdict> {
  if (notPlain === name) return no("the wallet isn't plain");
  if (OPENED[name] && WAITING[name] === 0n) return no("nothing waits");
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
    memberWallet: async (id) => {
      const name = NAMES.find((one) => ID[one] === id);
      return name ? keys[name].address : null;
    },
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

const claimOf = (...owners: Name[]) =>
  fc.record({
    owner: fc.constantFrom<Name>(...owners),
    blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
  });
const claimOfTheirs = claimOf(...NAMES);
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

/**
 * Cases of each kind of change, by default. A quarter of the owners drawn
 * are dave, whose opened pool has nothing waiting: every claim of his is
 * refused before it is read. Eight runs give the three others six, as many
 * as each change has where every owner can claim.
 */
const RUNS_PER_KIND = 8;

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
        // About 50 of them fall to the three owners who can claim (see RUNS_PER_KIND).
        propertyOptions(67)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "the statement's claim is Bench's own, byte for byte (its writer checked against the builder), an opened pool's with something waiting included",
    async () => {
      await fc.assert(
        fc.asyncProperty(claimOf("alice", "bob", "carol"), async (input) => {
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

  test(
    "an opened pool's claim, then any change, signed again or not: Bench signs and sends exactly what the statement allows",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          claimOf("carol", "dave"),
          changeArbitrary({ none: 6 }),
          fc.boolean(),
          async (input, change, signAgain) => {
            const wrong = await oneCase(input, change, signAgain);
            if (wrong) throw new Error(wrong);
          }
        ),
        propertyOptions(60)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "an owner whose wallet isn't a plain wallet any more: their claim as Bench builds it, or changed in any way, signed again or not: nothing may be signed, and nothing is simulated",
    async () => {
      // The three ways a signature of the wallet's key can change it, the
      // wallet holding 1 SOL each time.
      const ways = [
        { owner: BENCH_PROGRAM_ADDRESS, size: 0 },
        { owner: SYSTEM, size: 10 },
        { owner: SYSTEM, size: 80 },
      ];
      await fc.assert(
        fc.asyncProperty(
          claimOf("alice", "bob", "carol"),
          changeArbitrary({ none: 6 }),
          fc.boolean(),
          fc.constantFrom(...ways),
          async (input, change, signAgain, way) => {
            const wallet = keys[input.owner].address;
            notPlain = input.owner;
            chain.set({
              address: wallet,
              owner: way.owner,
              lamports: SOL,
              executable: false,
              data: new Uint8Array(way.size),
            });
            try {
              const wrong = await oneCase(input, change, signAgain);
              if (wrong) throw new Error(wrong);
            } finally {
              notPlain = null;
              chain.accounts.delete(wallet);
            }
          }
        ),
        propertyOptions(30)
      );
      // As Bench builds it, unchanged: refused as such.
      const wire = await build({
        owner: "alice",
        blockhash: new Uint8Array(32),
      });
      chain.set({
        address: keys.alice.address,
        owner: SYSTEM,
        lamports: SOL,
        executable: false,
        data: new Uint8Array(80),
      });
      try {
        const { deps, payer, seen } = bench();
        expect(await send("alice", wire, deps)).toMatchObject({
          kind: "refused",
          code: "owner_not_wallet",
        });
        expect(payer.signed).toHaveLength(0);
        expect(seen.simulated).toHaveLength(0);
        expect(seen.sent).toHaveLength(0);
      } finally {
        chain.accounts.delete(keys.alice.address);
      }
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "an opened pool with nothing waiting: the claim exactly as Bench builds it is refused as claims ended, before anything is simulated or signed",
    async () => {
      const wire = await build({
        owner: "dave",
        blockhash: new Uint8Array(32),
      });
      // Byte for byte the statement's claim of his: only what waits refuses it.
      const parsed = parseV1(wire);
      if (!parsed.ok) throw new Error(parsed.why);
      expect(
        sameBytes(
          wire.subarray(0, parsed.messageLength),
          theClaim("dave", parsed.tx.lifetime)
        )
      ).toBe(true);
      expect(await allowed(wire, "dave")).toEqual({
        allowed: false,
        why: "nothing waits",
      });
      const { deps, payer, seen } = bench();
      const outcome = await send("dave", wire, deps);
      expect(outcome).toMatchObject({ kind: "refused", code: "claims_ended" });
      expect(payer.signed).toHaveLength(0);
      expect(seen.simulated).toHaveLength(0);
      expect(seen.sent).toHaveLength(0);
    },
    PROPERTY_TIMEOUT_MS
  );
});
