import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import fc from "fast-check";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  setTransactionMessageLifetimeUsingDurableNonce,
  type Address,
  type Blockhash,
  type Instruction,
  type Nonce,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getCloseSaleInstructionAsync,
} from "../../generated/bench";
import { propertyOptions } from "../property-testing";
import { harms, memberView, type Asked } from "../testing/member-harm";
import {
  anchorDiscriminator,
  createSurvey,
  PROPERTY_TIMEOUT_MS,
  SURVEY,
  testKey,
} from "../testing/relay-harness";
import {
  applyChange,
  CHANGE_CASES,
  describeChange,
  ED25519_PROGRAM,
  SECP256R1_PROGRAM,
  type ChangeContext,
} from "../testing/relay-mutations";
import { addressAt, sameBytes } from "../testing/v1-wire";
import {
  checkPreparedClose,
  CLOSE_ASK_AGAIN_MS,
  CLOSE_MAX_ATTEMPTS,
  CLOSE_TOTAL_TIMEOUT_MS,
  closeTrustedSale,
  CloseSaleRequestError,
  type CloseSaleOutcome,
  type FetchLike,
} from "./client";
import {
  buildCloseSaleTransaction,
  CLOSE_SALE_BUDGET,
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
} from "./transactions";

/**
 * The browser's close against a wrong or compromised Bench server.
 *
 * Its check of a close Bench prepared (`checkPreparedClose`): the close Bench
 * would build, changed in any way the catalogue knows, must be refused
 * before the wallet is asked whenever signing it could harm the member
 * (testing/member-harm.ts), and every refusal is the check's own.
 * `close_sale` leaves no slot free: every account follows from the member's
 * wallet. A close runs on a recent blockhash, which Bench chooses; the fee
 * payer signs too, so whoever pays decides whether it is sent. The check
 * takes the payer from the chain's settings (here `payer`), never from
 * Bench's answer, so that holds for a wrong answer too.
 *
 * Its rules for asking again (`closeTrustedSale`), whatever Bench answers
 * and however long it takes: the wallet signs only the member's own close,
 * at most three, a new one only after the relay said the last one ran out;
 * the relay is only ever asked about the last signed close, with its very
 * bytes; "closed" is said only where the relay said it; and the close ends
 * within its 5 minutes.
 */

const SYSTEM = address("11111111111111111111111111111111");

let payer: Address;
let wallet: Address;
let otherWallet: Address;
let close: Asked;
let context: ChangeContext;

beforeAll(async () => {
  payer = (await testKey(1)).address;
  wallet = (await testKey(2)).address;
  otherWallet = (await testKey(3)).address;
  const [global] = await findGlobalPda();
  const [tokenState] = await findTokenStatePda({ owner: wallet });
  const [pullKeys] = await findPullKeysPda({ owner: wallet });
  close = {
    program: BENCH_PROGRAM_ADDRESS,
    data: anchorDiscriminator("close_sale"),
    accounts: [
      wallet,
      global,
      tokenState,
      pullKeys,
      address("Sysvar1nstructions1111111111111111111111111"),
    ],
    free: [],
    notMember: [],
  };
  const programs = [
    SYSTEM,
    BENCH_PROGRAM_ADDRESS,
    address(SECP256R1_PROGRAM),
    address(ED25519_PROGRAM),
    address("ComputeBudget111111111111111111111111111111"),
  ];
  context = {
    payer,
    member: wallet,
    caps: {
      computeUnitLimit: 30_000,
      loadedAccountsDataSizeLimit: 12 * 1024 * 1024,
      // The close's own fee (since 2026-11-30): the fee's "edge" is then no change.
      priorityFee: 100_000,
      heapSize: 256 * 1024,
    },
    pool: {
      addresses: [
        payer,
        wallet,
        otherWallet,
        global,
        tokenState,
        pullKeys,
        (await findTokenStatePda({ owner: otherWallet }))[0],
        (await findPullKeysPda({ owner: otherWallet }))[0],
        // What a wrong Bench could bring in to run the close on a durable
        // nonce: the sysvar its advance reads, and an account to hold one.
        address("SysvarRecentB1ockHashes11111111111111111111"),
        (await testKey(4)).address,
        ...programs,
      ],
      programs,
    },
  };
});

const blockhashFrom = (bytes: Uint8Array) =>
  addressAt(bytes) as string as Blockhash;

const preparedClose = fc.record({
  blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
});
type PreparedClose =
  typeof preparedClose extends fc.Arbitrary<infer T> ? T : never;

/** The close Bench builds, as base64 wire bytes. */
async function wireOf(
  of: { benchPayer?: Address; blockhash: Blockhash } & Partial<{
    owner: Address;
    config: typeof CLOSE_SALE_BUDGET;
  }>
): Promise<string> {
  return getBase64EncodedWireTransaction(
    await buildCloseSaleTransaction({
      benchPayer: of.benchPayer ?? payer,
      owner: of.owner ?? wallet,
      lifetime: { blockhash: of.blockhash, lastValidBlockHeight: 1_000n },
      config: of.config ?? CLOSE_SALE_BUDGET,
    })
  );
}

async function prepare(input: PreparedClose): Promise<Uint8Array> {
  return Uint8Array.from(
    getBase64Encoder().encode(
      await wireOf({ blockhash: blockhashFrom(input.blockhash) })
    )
  );
}

const check = (wire: Uint8Array) =>
  checkPreparedClose(getBase64Decoder().decode(wire), {
    wallet,
    benchPayer: payer,
  }).then(
    (signer) => ({ kind: "accepted" as const, signer }),
    (error: unknown) =>
      error instanceof CloseSaleRequestError
        ? { kind: "refused" as const, code: error.code }
        : { kind: "crashed" as const, error }
  );

const survey = createSurvey("checkPreparedClose");
afterAll(() => survey.print());

/** Cases of each kind of change, by default: 48 cases of change, 720 in all. */
const RUNS_PER_KIND = 15;

describe("the browser's check of a prepared close, against a wrong Bench", () => {
  for (const { name: kind, arbitrary } of CHANGE_CASES) {
    test(
      `whatever Bench sends instead (${kind}), the wallet is asked only for what can't harm the member, and every refusal is the check's own`,
      async () => {
        await fc.assert(
          fc.asyncProperty(preparedClose, arbitrary, async (input, change) => {
            const prepared = await prepare(input);
            const wire = applyChange(prepared, change, context);
            const harm = harms(wire, wallet, close);
            const outcome = await check(wire);
            const changed = !sameBytes(wire, prepared);
            survey.count(
              outcome.kind === "accepted"
                ? changed
                  ? `accepted changed: ${change.kind}${harm ? ` (HARM: ${harm})` : ""}`
                  : "accepted as prepared"
                : outcome.kind === "refused"
                  ? `refused ${outcome.code}`
                  : "crashed"
            );
            const wrong =
              outcome.kind === "crashed"
                ? `crashed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
                : outcome.kind === "accepted" && harm
                  ? `the wallet would be asked to sign harm: ${harm}`
                  : outcome.kind === "accepted" &&
                      !memberView(wire, wallet)?.signs
                    ? "accepted, yet the member doesn't sign"
                    : !changed && outcome.kind !== "accepted"
                      ? "refused what Bench prepared"
                      : null;
            if (!wrong) return;
            const report = `${wrong}: ${describeChange(change)}`;
            if (!SURVEY) throw new Error(report);
            survey.note(`${wrong} | ${change.kind}`, report);
          }),
          propertyOptions(RUNS_PER_KIND)
        );
      },
      PROPERTY_TIMEOUT_MS
    );
  }

  test(
    "whatever payer Bench's answer names, the wallet is asked only for a close Bench's payer alone can send",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            payer: fc.oneof(
              fc.constantFrom("bench", "other", "member"),
              fc.uint8Array({ minLength: 32, maxLength: 32 })
            ),
            blockhash: fc.uint8Array({ minLength: 32, maxLength: 32 }),
          }),
          async (input) => {
            const feePayer =
              input.payer === "bench"
                ? payer
                : input.payer === "other"
                  ? otherWallet
                  : input.payer === "member"
                    ? wallet
                    : addressAt(input.payer);
            const wire = Uint8Array.from(
              getBase64Encoder().encode(
                await wireOf({
                  benchPayer: feePayer,
                  blockhash: blockhashFrom(input.blockhash),
                })
              )
            );
            const outcome = await check(wire);
            if (outcome.kind === "accepted")
              expect(harms(wire, wallet, close)).toBeNull();
            // Bench's own close, and nothing else, is taken.
            expect(outcome).toEqual(
              feePayer === payer
                ? { kind: "accepted", signer: wallet }
                : {
                    kind: "refused",
                    code:
                      feePayer === wallet
                        ? "bad_transaction"
                        : "wrong_transaction",
                  }
            );
          }
        ),
        propertyOptions(60)
      );
    },
    PROPERTY_TIMEOUT_MS
  );

  test(
    "what Bench prepared is taken, on whatever blockhash, and its signer is the member",
    async () => {
      await fc.assert(
        fc.asyncProperty(preparedClose, async (input) => {
          const wire = await prepare(input);
          expect(harms(wire, wallet, close)).toBeNull();
          expect(await check(wire)).toEqual({
            kind: "accepted",
            signer: wallet,
          });
        }),
        propertyOptions(10)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});

// ---------------------------------------------------------------- the client's rules

/** How Bench's answer leaves the close: what the relay's answers say. */
const ASK_AGAIN_CODES = ["close_pending", "send_failed", "unavailable"];
const SETTLED_CODES = ["expired", "close_failed"];
const STATUS_OF: Record<string, number> = {
  close_pending: 409,
  send_failed: 502,
  unavailable: 503,
  expired: 409,
  close_failed: 409,
  rate_limited: 429,
  bad_transaction: 400,
  simulation_failed: 422,
  signed_out: 401,
  empty_sale: 409,
  sale_not_open: 409,
  payer_low: 503,
};

/** A request's answer: what it is, and how long it takes. */
type Timed<T> = T & { takes: number };
type PrepareAnswer = Timed<
  | { kind: "close"; blockhash: number }
  | { kind: "wrong"; which: number }
  | { kind: "refused"; code: string }
  | { kind: "unreadable" | "lost" | "timesOut" }
>;
type RelayAnswer = Timed<
  | { kind: "closed"; launch: CloseSaleOutcome["launch"]; signature: boolean }
  | { kind: "pending" }
  | { kind: "refused"; code: string }
  | { kind: "unreadable" | "lost" | "timesOut" }
>;

/** How long an answer takes: mostly at once, sometimes long, now and then past the request's own limit. */
const took = (long: number) =>
  fc.oneof(
    { weight: 4, arbitrary: fc.constant(0) },
    { weight: 2, arbitrary: fc.integer({ min: 0, max: 10_000 }) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: long }) }
  );
const timed = <T extends object>(arbitrary: fc.Arbitrary<T>, long: number) =>
  fc
    .tuple(arbitrary, took(long))
    .map(([answer, takes]): Timed<T> => ({ ...answer, takes }));
const refusedWith = (...codes: Array<[string, number]>) =>
  fc.oneof(
    ...codes.map(([code, weight]) => ({
      weight,
      arbitrary: fc.constant({ kind: "refused" as const, code }),
    }))
  );
const unanswered = fc.constantFrom(
  { kind: "unreadable" as const },
  { kind: "lost" as const },
  { kind: "timesOut" as const }
);

/** The member's own close on one of a few blockhashes, as Bench builds it. */
const BLOCKHASHES = 3;
const prepareAnswer: fc.Arbitrary<PrepareAnswer> = timed(
  fc.oneof(
    {
      weight: 12,
      arbitrary: fc.record({
        kind: fc.constant("close" as const),
        blockhash: fc.nat({ max: BLOCKHASHES - 1 }),
      }),
    },
    {
      weight: 1,
      arbitrary: fc.record({
        kind: fc.constant("wrong" as const),
        which: fc.nat({ max: 5 }),
      }),
    },
    {
      weight: 3,
      arbitrary: refusedWith(
        ["sale_not_open", 4],
        ["empty_sale", 1],
        ["unavailable", 1],
        ["rate_limited", 1],
        ["payer_low", 1],
        ["simulation_failed", 1]
      ),
    },
    { weight: 1, arbitrary: unanswered }
  ),
  40_000
);
const relayAnswer: fc.Arbitrary<RelayAnswer> = timed(
  fc.oneof(
    {
      weight: 2,
      arbitrary: fc.record({
        kind: fc.constant("closed" as const),
        launch: fc.constantFrom("launched" as const, "pending", "failed"),
        signature: fc.boolean(),
      }),
    },
    { weight: 3, arbitrary: fc.constant({ kind: "pending" as const }) },
    {
      weight: 7,
      arbitrary: refusedWith(
        ["close_pending", 1],
        ["send_failed", 1],
        ["unavailable", 1],
        ["expired", 5],
        ["close_failed", 1],
        ["rate_limited", 1],
        ["bad_transaction", 1],
        ["simulation_failed", 1],
        ["signed_out", 1],
        ["empty_sale", 1]
      ),
    },
    { weight: 2, arbitrary: unanswered }
  ),
  200_000
);

/** Whether a relay answer leaves open what became of the close. */
const leavesOpen = (answer: RelayAnswer) =>
  answer.kind === "pending" ||
  answer.kind === "unreadable" ||
  answer.kind === "lost" ||
  answer.kind === "timesOut" ||
  (answer.kind === "refused" && ASK_AGAIN_CODES.includes(answer.code));

/** The last valid block height fake Bench answers with a close: one per blockhash. */
const heightOfClose = (wire: string): string =>
  String(1_000 + Math.max(0, valid.indexOf(wire)));

type Event =
  | { kind: "prepare"; answer: PrepareAnswer }
  | { kind: "sign"; wire: string }
  | {
      kind: "relay";
      transaction: string;
      lastValidBlockHeight: unknown;
      answer: RelayAnswer;
    }
  | { kind: "sleep"; ms: number };

const json = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const refusalBody = (code: string) => ({
  error: { code, message: `refused: ${code}` },
});

/** The member's own closes, and closes that aren't (one of each kind). */
let valid: string[];
let wrongCloses: string[];

async function closeMadeOf(parts: {
  extra?: Instruction;
  nonceAuthority?: Address;
}): Promise<string> {
  const ix = await getCloseSaleInstructionAsync({
    owner: createNoopSigner(wallet),
  });
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(payer), m),
    (m) => appendTransactionMessageInstruction(ix, m),
    (m) =>
      parts.extra ? appendTransactionMessageInstruction(parts.extra, m) : m,
    (m) =>
      parts.nonceAuthority
        ? setTransactionMessageLifetimeUsingDurableNonce(
            {
              nonce: blockhashFrom(
                new Uint8Array(32).fill(7)
              ) as string as Nonce,
              nonceAccountAddress: otherWallet,
              nonceAuthorityAddress: parts.nonceAuthority,
            },
            m
          )
        : setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: blockhashFrom(new Uint8Array(32).fill(7)),
              lastValidBlockHeight: 1_000n,
            },
            m
          ),
    (m) => setTransactionMessageConfig(CLOSE_SALE_BUDGET, m)
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** The close as Bench builds it, but in a version 0 transaction. */
async function versionZeroClose(): Promise<string> {
  const ix = await getCloseSaleInstructionAsync({
    owner: createNoopSigner(wallet),
  });
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(payer), m),
    (m) => appendTransactionMessageInstruction(ix, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: blockhashFrom(new Uint8Array(32).fill(7)),
          lastValidBlockHeight: 1_000n,
        },
        m
      )
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

beforeAll(async () => {
  valid = await Promise.all(
    Array.from({ length: BLOCKHASHES }, (_, i) =>
      wireOf({ blockhash: blockhashFrom(new Uint8Array(32).fill(10 + i)) })
    )
  );
  const transfer: Instruction = {
    programAddress: SYSTEM,
    accounts: [
      { address: wallet, role: AccountRole.WRITABLE_SIGNER },
      { address: otherWallet, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.from([
      ...getU32Encoder().encode(2),
      ...getU64Encoder().encode(1_000_000_000n),
    ]),
  };
  const blockhash = blockhashFrom(new Uint8Array(32).fill(10));
  wrongCloses = [
    await wireOf({ blockhash, owner: otherWallet }),
    await wireOf({ blockhash, benchPayer: otherWallet }),
    await wireOf({
      blockhash,
      config: {
        ...CLOSE_SALE_BUDGET,
        computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT + 1,
      },
    }),
    await closeMadeOf({ extra: transfer }),
    await closeMadeOf({ nonceAuthority: payer }),
    await versionZeroClose(),
  ];
});

/**
 * Runs a close against Bench answering `prepares` and `relays` in turn (then
 * "unavailable" to a prepare and no answer to the relay), on a clock that
 * moves only as requests take time and the client waits. A request takes
 * what its answer takes, or ends at its own time limit, whichever comes
 * first, as the browser's abort would end it.
 */
async function runClose(prepares: PrepareAnswer[], relays: RelayAnswer[]) {
  const start = 1_700_000_000_000;
  let now = start;
  let readings = 0;
  const events: Event[] = [];
  const limits = new WeakMap<AbortSignal, number>();
  const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const signal = new AbortController().signal;
    limits.set(signal, ms);
    return signal;
  });
  let p = 0;
  let r = 0;
  const fetch: FetchLike = async (path, init) => {
    const limit = limits.get(init.signal!) ?? Infinity;
    const toPrepare = path === "/api/close-sale/prepare";
    let answer: PrepareAnswer | RelayAnswer = toPrepare
      ? (prepares[p++] ?? { kind: "refused", code: "unavailable", takes: 0 })
      : (relays[r++] ?? { kind: "lost", takes: 0 });
    // Its time limit ends a request that takes longer.
    if (answer.takes > limit || answer.kind === "timesOut") {
      answer = { kind: "timesOut", takes: limit };
    }
    if (toPrepare)
      events.push({ kind: "prepare", answer: answer as PrepareAnswer });
    else
      events.push({
        kind: "relay",
        ...(JSON.parse(String(init.body)) as {
          transaction: string;
          lastValidBlockHeight: unknown;
        }),
        answer: answer as RelayAnswer,
      });
    now += answer.takes;
    switch (answer.kind) {
      case "timesOut":
        throw new DOMException("The operation timed out.", "TimeoutError");
      case "lost":
        throw new TypeError("Failed to fetch");
      case "unreadable":
        return json(200, "not json");
      case "refused":
        return json(STATUS_OF[answer.code] ?? 409, refusalBody(answer.code));
      // With the last valid block height of the close's blockhash.
      case "close":
        return json(200, {
          transaction: valid[answer.blockhash],
          lastValidBlockHeight: heightOfClose(valid[answer.blockhash]),
        });
      case "wrong":
        return json(200, {
          transaction: wrongCloses[answer.which],
          lastValidBlockHeight: "1000",
        });
      case "pending":
        return json(202, { status: "pending", signature: "sig" });
      case "closed":
        return json(200, {
          status: "closed",
          launch: answer.launch,
          ...(answer.signature ? { signature: "sig" } : {}),
        });
    }
  };
  try {
    const result: { outcome?: CloseSaleOutcome; error?: unknown } =
      await closeTrustedSale(
        { wallet, benchPayer: payer },
        {
          fetch,
          signTransaction: async (wire) => {
            events.push({ kind: "sign", wire });
            return `${wire}+signed`;
          },
          // A close that never stops fails here instead of running until the
          // machine runs out of memory: see fakeClock in client.test.ts.
          clock: {
            now: () => {
              if (++readings > 10_000)
                throw new Error(
                  "the close never stopped: the clock was read 10,000 times"
                );
              return now;
            },
            sleep: async (ms) => {
              events.push({ kind: "sleep", ms });
              now += ms;
              if (now - start > 3_600_000)
                throw new Error("the close never stopped: an hour went by");
            },
          },
        }
      ).then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ error })
      );
    return { ...result, events, elapsed: now - start };
  } finally {
    timeout.mockRestore();
  }
}

const rulesSurvey = createSurvey("closeTrustedSale");
afterAll(() => rulesSurvey.print());

describe("the browser's close, whatever Bench answers", () => {
  test("what harms the member, as the properties read it: a transfer from their wallet, and any durable nonce, Bench's payer its authority or not", async () => {
    const harmOf = (wire: string) =>
      harms(Uint8Array.from(getBase64Encoder().encode(wire)), wallet, close);
    for (const wire of valid) expect(harmOf(wire)).toBeNull();
    expect(harmOf(wrongCloses[3])).toBe("2 instructions name the member");
    for (const nonceAuthority of [payer, wallet])
      expect(harmOf(await closeMadeOf({ nonceAuthority }))).toBe(
        "a durable nonce"
      );
  });

  test(
    "the wallet signs only the member's own close, at most three, a new one only after the last ran out; the relay is asked only about the last signed close, with its very bytes; closed only where the relay said so; and all within 5 minutes",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(prepareAnswer, { minLength: 1, maxLength: 4 }),
          fc.array(relayAnswer, { maxLength: 40 }),
          async (prepares, relays) => {
            const { outcome, error, events, elapsed } = await runClose(
              prepares,
              relays
            );
            const signs = events.filter((event) => event.kind === "sign");
            const relayed = events.filter((event) => event.kind === "relay");
            const askedAgainAfterSaleNotOpen = events.some(
              (event, i) =>
                event.kind === "prepare" &&
                event.answer.kind === "refused" &&
                event.answer.code === "sale_not_open" &&
                events[i + 1]?.kind === "relay"
            );
            rulesSurvey.count(
              `${outcome ? "closed" : (error as { code?: string }).code} after ${signs.length} signed${askedAgainAfterSaleNotOpen ? ", asked again after sale_not_open" : ""}${elapsed === CLOSE_TOTAL_TIMEOUT_MS ? ", at the deadline" : ""}`
            );
            // Only the member's own close, as Bench builds it, is signed.
            for (const { wire } of signs) {
              expect(valid).toContain(wire);
              const bytes = Uint8Array.from(getBase64Encoder().encode(wire));
              expect(harms(bytes, wallet, close)).toBeNull();
            }
            expect(signs.length).toBeLessThanOrEqual(CLOSE_MAX_ATTEMPTS);
            expect(
              events.filter((event) => event.kind === "prepare").length
            ).toBeLessThanOrEqual(CLOSE_MAX_ATTEMPTS);
            let lastSigned: string | null = null;
            let lastRelay: RelayAnswer | null = null;
            // Whether an answer about the last signed close left it open
            // since it was signed, or since the relay last said what became
            // of it.
            let open = false;
            for (const event of events) {
              if (event.kind === "sign") {
                // A new close only after the relay said the last one ran out.
                if (lastSigned !== null)
                  expect(lastRelay).toMatchObject({
                    kind: "refused",
                    code: "expired",
                  });
                lastSigned = `${event.wire}+signed`;
                lastRelay = null;
                open = false;
              } else if (event.kind === "relay") {
                // Only ever the last signed close, with its very bytes, and
                // the last valid block height prepare answered with it
                // (the second review's H-17).
                expect(event.transaction).toBe(lastSigned!);
                expect(event.lastValidBlockHeight).toBe(
                  heightOfClose(lastSigned!.replace(/\+signed$/, ""))
                );
                lastRelay = event.answer;
                open =
                  event.answer.kind === "refused" &&
                  SETTLED_CODES.includes(event.answer.code)
                    ? false
                    : open || leavesOpen(event.answer);
              } else if (event.kind === "sleep") {
                // Waiting only to ask again about a close left open.
                expect(lastRelay !== null && leavesOpen(lastRelay)).toBe(true);
                expect(event.ms).toBeLessThanOrEqual(CLOSE_ASK_AGAIN_MS);
              }
            }
            expect(elapsed).toBeLessThanOrEqual(CLOSE_TOTAL_TIMEOUT_MS);
            if (outcome) {
              // Closed only where the relay said so, as it said it.
              expect(lastRelay).toMatchObject({ kind: "closed" });
              const said = lastRelay as Extract<
                RelayAnswer,
                { kind: "closed" }
              >;
              expect(outcome).toEqual({
                status: "closed",
                ...(said.signature ? { signature: "sig" } : {}),
                launch: said.launch,
              });
              return;
            }
            expect(error).toBeInstanceOf(CloseSaleRequestError);
            const code = (error as CloseSaleRequestError).code;
            if (code === "not_confirmed") {
              // Only where the relay was asked and left the close open.
              expect(relayed.length).toBeGreaterThan(0);
              expect(open).toBe(true);
            } else if (
              lastRelay !== null &&
              lastRelay.kind === "refused" &&
              !ASK_AGAIN_CODES.includes(lastRelay.code) &&
              events.at(-1)?.kind === "relay"
            ) {
              // The relay's last word stands: where it didn't say what became
              // of the close after an answer that left it open, it is
              // not_confirmed instead (above).
              expect(open && !SETTLED_CODES.includes(lastRelay.code)).toBe(
                false
              );
              // Except a run-out after prepare found the sale closed: the
              // relay's node hasn't seen the close yet, and prepare's word
              // stands.
              const lastPrepare = events.findLast(
                (event) => event.kind === "prepare"
              );
              const afterSaleNotOpen =
                lastPrepare?.answer.kind === "refused" &&
                lastPrepare.answer.code === "sale_not_open";
              expect(code).toBe(
                afterSaleNotOpen && lastRelay.code === "expired"
                  ? "sale_not_open"
                  : lastRelay.code
              );
            }
          }
        ),
        propertyOptions(300)
      );
    },
    PROPERTY_TIMEOUT_MS
  );
});
