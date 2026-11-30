import { describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstruction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  getU32Encoder,
  getU64Encoder,
  pipe,
  prependTransactionMessageInstruction,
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
  getCloseSaleInstructionAsync,
} from "../../generated/bench";
import {
  checkPreparedClose,
  CLOSE_ASK_AGAIN_MS,
  CLOSE_MAX_ATTEMPTS,
  CLOSE_PREPARE_TIMEOUT_MS,
  CLOSE_RELAY_TIMEOUT_MS,
  CLOSE_TOTAL_TIMEOUT_MS,
  closeTrustedSale,
  CloseSaleRequestError,
  type CloseSaleClientDeps,
  type CloseSaleOutcome,
  type CloseSaleStage,
  type FetchLike,
} from "./client";
import {
  buildCloseSaleTransaction,
  CLOSE_SALE_BUDGET,
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
} from "./transactions";

/** An address of 32 equal bytes. */
const addressOf = (byte: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));
const blockhashOf = (byte: number) =>
  addressOf(100 + byte) as string as Blockhash;

const WALLET = addressOf(1);
/** Bench's payer, as the program's global settings name it. */
const BENCH_PAYER = addressOf(2);
const OTHER = addressOf(4);
const SYSTEM = address("11111111111111111111111111111111");

/** The close Bench's prepare builds for the member, with empty signatures. */
async function preparedClose(
  of: {
    owner?: Address;
    benchPayer?: Address;
    blockhash?: Blockhash;
    config?: typeof CLOSE_SALE_BUDGET;
    programAddress?: Address;
  } = {}
): Promise<string> {
  return getBase64EncodedWireTransaction(
    await buildCloseSaleTransaction({
      benchPayer: of.benchPayer ?? BENCH_PAYER,
      owner: of.owner ?? WALLET,
      lifetime: {
        blockhash: of.blockhash ?? blockhashOf(1),
        lastValidBlockHeight: 1_000n,
      },
      config: of.config ?? CLOSE_SALE_BUDGET,
      ...(of.programAddress ? { programAddress: of.programAddress } : {}),
    })
  );
}

/** A close put together by hand, so a test can change one part of it. */
async function closeMadeOf(parts: {
  close?: Instruction;
  /** Added after the close, or before it. */
  extra?: Instruction;
  extraFirst?: boolean;
  /** A durable nonce in place of the blockhash. */
  nonceAuthority?: Address;
}): Promise<string> {
  const close =
    parts.close ??
    (await getCloseSaleInstructionAsync({ owner: createNoopSigner(WALLET) }));
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(createNoopSigner(BENCH_PAYER), m),
    (m) => appendTransactionMessageInstruction(close, m),
    (m) =>
      parts.extra
        ? parts.extraFirst
          ? prependTransactionMessageInstruction(parts.extra, m)
          : appendTransactionMessageInstruction(parts.extra, m)
        : m,
    (m) =>
      parts.nonceAuthority
        ? setTransactionMessageLifetimeUsingDurableNonce(
            {
              nonce: blockhashOf(1) as string as Nonce,
              nonceAccountAddress: addressOf(9),
              nonceAuthorityAddress: parts.nonceAuthority,
            },
            m
          )
        : setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: blockhashOf(1), lastValidBlockHeight: 1_000n },
            m
          ),
    (m) => setTransactionMessageConfig(CLOSE_SALE_BUDGET, m)
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** The close as Bench builds it, but in a version 0 transaction. */
async function versionZeroClose(): Promise<string> {
  const close = await getCloseSaleInstructionAsync({
    owner: createNoopSigner(WALLET),
  });
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) =>
      setTransactionMessageFeePayerSigner(createNoopSigner(BENCH_PAYER), m),
    (m) => appendTransactionMessageInstruction(close, m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        { blockhash: blockhashOf(1), lastValidBlockHeight: 1_000n },
        m
      )
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** A System Program transfer from `source`, signed by it. */
function transferOf(
  source: Address,
  destination: Address,
  lamports: bigint
): Instruction {
  return {
    programAddress: SYSTEM,
    accounts: [
      { address: source, role: AccountRole.WRITABLE_SIGNER },
      { address: destination, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.from([
      ...getU32Encoder().encode(2),
      ...getU64Encoder().encode(lamports),
    ]),
  };
}

const FIRST = await preparedClose({ blockhash: blockhashOf(1) });
const SECOND = await preparedClose({ blockhash: blockhashOf(2) });
const THIRD = await preparedClose({ blockhash: blockhashOf(3) });

const ASKED = { wallet: WALLET, benchPayer: BENCH_PAYER };

describe("what the member's browser signs", () => {
  test("the close Bench prepares for the member's own wallet is taken, on whatever blockhash Bench chose", async () => {
    for (const wire of [FIRST, SECOND, THIRD])
      expect(await checkPreparedClose(wire, ASKED)).toBe(WALLET);
  });

  const refusedAs = async (
    wire: string,
    code: string,
    why?: string,
    asked = ASKED
  ) => {
    const error = await checkPreparedClose(wire, asked).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(CloseSaleRequestError);
    expect(error).toMatchObject({ code, status: 0 });
    if (why) expect((error as Error).message).toContain(why);
  };

  test("another wallet's close is refused", async () => {
    await refusedAs(
      await preparedClose({ owner: OTHER }),
      "wrong_transaction",
      "another wallet"
    );
  });

  test("a close another key would pay for is refused: that key, not Bench's relay, would decide whether it lands", async () => {
    await refusedAs(
      await preparedClose({ benchPayer: OTHER }),
      "wrong_transaction",
      "another key than Bench's payer"
    );
    // The payer is the one this browser read from the chain, whatever the
    // close names: Bench's payer's own close is refused to a page that read
    // another.
    await refusedAs(
      FIRST,
      "wrong_transaction",
      "another key than Bench's payer",
      {
        wallet: WALLET,
        benchPayer: OTHER,
      }
    );
  });

  test("T14 (the second review's H-37 and H-28): the close is held to the payer this browser's read of the chain names, and to nothing Bench answers", async () => {
    // A prepare built with OTHER passes where the chain the page read names
    // OTHER: the check trusts the browser's RPC for the payer, which is why
    // that RPC is pinned in the bundle at go-live (H-28).
    expect(
      await checkPreparedClose(await preparedClose({ benchPayer: OTHER }), {
        wallet: WALLET,
        benchPayer: OTHER,
      })
    ).toBe(WALLET);
    // The same prepare is refused where the chain names Bench's payer.
    await refusedAs(
      await preparedClose({ benchPayer: OTHER }),
      "wrong_transaction",
      "another key than Bench's payer"
    );
  });

  test("anything added to the close is refused: a transfer from the member's wallet, after the close or before it", async () => {
    for (const extraFirst of [false, true])
      await refusedAs(
        await closeMadeOf({
          extra: transferOf(WALLET, OTHER, 1_000_000_000n),
          extraFirst,
        }),
        "wrong_transaction",
        "differs"
      );
    // One that doesn't name the member is no better.
    await refusedAs(
      await closeMadeOf({ extra: transferOf(BENCH_PAYER, OTHER, 1n) }),
      "wrong_transaction",
      "differs"
    );
  });

  test("a close_sale of another program, with other data, or for another token state is refused", async () => {
    const own = await getCloseSaleInstructionAsync({
      owner: createNoopSigner(WALLET),
    });
    await refusedAs(
      await closeMadeOf({
        close: await getCloseSaleInstructionAsync(
          { owner: createNoopSigner(WALLET) },
          { programAddress: OTHER }
        ),
      }),
      "wrong_transaction",
      "differs"
    );
    const flipped = Uint8Array.from(own.data);
    flipped[0] ^= 1;
    await refusedAs(
      await closeMadeOf({ close: { ...own, data: flipped } }),
      "wrong_transaction",
      "differs"
    );
    await refusedAs(
      await closeMadeOf({
        close: {
          ...own,
          accounts: own.accounts.map((meta, i) =>
            i === 2 ? { ...meta, address: OTHER } : meta
          ),
        },
      }),
      "wrong_transaction",
      "differs"
    );
    // The close as Bench builds it, put together here, is taken.
    expect(await checkPreparedClose(await closeMadeOf({}), ASKED)).toBe(WALLET);
  });

  test("a close on a durable nonce is refused, Bench's payer as its authority or the member: it could be landed whenever its authority liked", async () => {
    for (const nonceAuthority of [BENCH_PAYER, WALLET])
      await refusedAs(
        await closeMadeOf({ nonceAuthority }),
        "wrong_transaction",
        "differs"
      );
    // A third key as its authority signs too: refused before it is built.
    await refusedAs(
      await closeMadeOf({ nonceAuthority: OTHER }),
      "bad_transaction",
      "unexpected signers"
    );
  });

  test("a budget other than the one every close states is refused", async () => {
    const fee = CLOSE_SALE_BUDGET.priorityFeeLamports as bigint;
    // The close's own priority fee is part of that budget (since
    // 2026-11-30): none, less or more is another transaction.
    const { priorityFeeLamports: _fee, ...withoutFee } = CLOSE_SALE_BUDGET;
    void _fee;
    for (const config of [
      withoutFee,
      { ...CLOSE_SALE_BUDGET, priorityFeeLamports: 0n },
      { ...CLOSE_SALE_BUDGET, priorityFeeLamports: 1n },
      { ...CLOSE_SALE_BUDGET, priorityFeeLamports: fee - 1n },
      { ...CLOSE_SALE_BUDGET, priorityFeeLamports: fee + 1n },
      {
        ...CLOSE_SALE_BUDGET,
        computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT + 1,
      },
      { computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT },
    ])
      await refusedAs(
        await preparedClose({ config }),
        "wrong_transaction",
        "differs"
      );
  });

  test("the member's wallet never pays: as the fee payer it is the close's only signer, which is refused", async () => {
    await refusedAs(
      await preparedClose({ benchPayer: WALLET }),
      "bad_transaction",
      "unexpected signers"
    );
  });

  test("a close that isn't version 1 is refused", async () => {
    await refusedAs(await versionZeroClose(), "wrong_transaction", "version 1");
  });

  test("bytes that aren't a transaction are refused as unreadable", async () => {
    for (const wire of ["not a transaction", "", "AAAA"])
      await refusedAs(wire, "bad_transaction");
  });

  test("a close for a program at another address is taken where that program is asked for", async () => {
    const elsewhere = await preparedClose({ programAddress: OTHER });
    expect(await checkPreparedClose(elsewhere, ASKED, OTHER)).toBe(WALLET);
    await refusedAs(elsewhere, "wrong_transaction", "differs");
    expect(BENCH_PROGRAM_ADDRESS).not.toBe(OTHER);
  });
});

type Call = { path: string; init: RequestInit; body: unknown };

/**
 * What Bench answers a request: a status and a body (taking `takes`
 * milliseconds of the test's clock), no answer at all until the request's
 * own time limit ends it ("silent"), the same as the request's time limit
 * would end it after `timesOut` milliseconds of the test's clock, or a
 * connection that fails ("lost").
 */
type Answer =
  | { status: number; body: unknown; takes?: number }
  | { timesOut: number }
  | "silent"
  | "lost";

/**
 * A clock that moves only when a request takes time or the client waits:
 * nothing waits for real.
 *
 * A close that never stops fails its test here. The fake answers come at
 * once, so such a close runs only microtasks, the test runner's own time
 * limit never fires, and the test grows until the machine runs out of memory
 * (twice on 2026-11-16, with a defect copy that ignored the deadline). So
 * the clock throws once it passes an hour (a close stops after 5 minutes),
 * or is read more than 10,000 times (a close that never waits). The client
 * reads and waits outside its own `try`, so the error reaches the test.
 */
function fakeClock() {
  const start = 1_700_000_000_000;
  let now = start;
  let readings = 0;
  const slept: number[] = [];
  return {
    slept,
    elapsed: () => now - start,
    advance: (ms: number) => {
      now += ms;
    },
    clock: {
      now: () => {
        if (++readings > 10_000)
          throw new Error(
            "the close never stopped: the clock was read 10,000 times"
          );
        return now;
      },
      sleep: async (ms: number) => {
        slept.push(ms);
        now += ms;
        if (now - start > 3_600_000)
          throw new Error("the close never stopped: an hour went by");
      },
    },
  };
}

/** A fetch answering each call in turn, recording it. */
function fakeFetch(
  answers: Answer[] | ((call: Call, index: number) => Answer),
  time: ReturnType<typeof fakeClock>
) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const call = { path, init, body: JSON.parse(String(init.body)) };
    calls.push(call);
    const answer =
      typeof answers === "function"
        ? answers(call, calls.length - 1)
        : answers[calls.length - 1];
    if (answer === undefined) throw new Error("no answer left");
    if (answer === "lost") throw new TypeError("Failed to fetch");
    // Never answers: only the call's own time limit ends it.
    if (answer === "silent")
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(init.signal!.reason)
        )
      );
    if ("timesOut" in answer) {
      time.advance(answer.timesOut);
      throw new DOMException("The operation timed out.", "TimeoutError");
    }
    if (answer.takes) time.advance(answer.takes);
    return new Response(
      typeof answer.body === "string"
        ? answer.body
        : JSON.stringify(answer.body),
      {
        status: answer.status,
        headers: { "content-type": "application/json" },
      }
    );
  };
  return { fetch, calls };
}

/**
 * The last valid block height prepare answers with each close: the second
 * and third closes are on later blockhashes than the first.
 */
const heightOf = (transaction: string): string =>
  transaction === SECOND ? "2000" : transaction === THIRD ? "3000" : "1000";

const prepared = (transaction: string, takes?: number): Answer => ({
  status: 200,
  body: { transaction, lastValidBlockHeight: heightOf(transaction) },
  takes,
});
const closed = (
  launch: CloseSaleOutcome["launch"] = "launched",
  signature?: string,
  takes?: number
): Answer => ({
  status: 200,
  body: { status: "closed", ...(signature ? { signature } : {}), launch },
  takes,
});
const onItsWay = (takes?: number): Answer => ({
  status: 202,
  body: { status: "pending", signature: "sig" },
  takes,
});
const refusal = (
  status: number,
  code: string,
  logs?: string[],
  takes?: number
): Answer => ({
  status,
  body: { error: { code, message: `refused: ${code}`, ...(logs && { logs }) } },
  takes,
});

/** Signs by marking the transaction, and records what it was given. */
function fakeSigner() {
  const signed: string[] = [];
  return {
    signed,
    signTransaction: async (transaction: string) => {
      signed.push(transaction);
      return `${transaction}+signed`;
    },
  };
}

/** Closes with Bench answering `answers`, on the test's own clock. */
async function closeWith(
  answers: Answer[] | ((call: Call, index: number) => Answer),
  deps: CloseSaleClientDeps = {}
) {
  const time = fakeClock();
  const { fetch, calls } = fakeFetch(answers, time);
  const signer = fakeSigner();
  const stages: CloseSaleStage[] = [];
  const result: { outcome?: CloseSaleOutcome; error?: unknown } =
    await closeTrustedSale(ASKED, {
      fetch,
      ...signer,
      onStage: (stage) => stages.push(stage),
      clock: time.clock,
      ...deps,
    }).then(
      (outcome) => ({ outcome }),
      (error: unknown) => ({ error })
    );
  return {
    ...result,
    calls,
    paths: calls.map((call) => call.path.replace("/api/close-sale/", "")),
    /** What each request to the relay carried. */
    relayed: calls
      .filter((call) => call.path === "/api/close-sale/relay")
      .map((call) => (call.body as { transaction: string }).transaction),
    /** The last valid block height each request to the relay carried. */
    relayedHeights: calls
      .filter((call) => call.path === "/api/close-sale/relay")
      .map(
        (call) =>
          (call.body as { lastValidBlockHeight: unknown }).lastValidBlockHeight
      ),
    signed: signer.signed,
    stages,
    time,
  };
}

const ROUND: CloseSaleStage[] = ["preparing", "signing", "confirming"];

describe("the close-sale client", () => {
  test("prepare, one signature, relay: closed and launched", async () => {
    const run = await closeWith([prepared(FIRST), closed("launched", "sig1")]);
    expect(run.outcome).toEqual({
      status: "closed",
      signature: "sig1",
      launch: "launched",
    });
    expect(run.signed).toEqual([FIRST]);
    expect(run.stages).toEqual(ROUND);
    expect(run.paths).toEqual(["prepare", "relay"]);
    // The sale is the member's own: prepare names nothing.
    expect(run.calls[0].init.method).toBe("POST");
    expect(run.calls[0].body).toEqual({});
    expect(run.relayed).toEqual([`${FIRST}+signed`]);
    expect(run.time.slept).toEqual([]);
  });

  test("a prepared transaction that isn't the member's own close is never signed or relayed", async () => {
    for (const wire of [
      await preparedClose({ owner: OTHER }),
      await preparedClose({ benchPayer: OTHER }),
      await closeMadeOf({ extra: transferOf(WALLET, OTHER, 1n) }),
      await closeMadeOf({ nonceAuthority: BENCH_PAYER }),
    ]) {
      const run = await closeWith([prepared(wire)]);
      expect(run.error).toMatchObject({ code: "wrong_transaction" });
      expect(run.signed).toEqual([]);
      expect(run.paths).toEqual(["prepare"]);
      expect(run.stages).toEqual(["preparing"]);
    }
  });

  test("a launch that is still on its way or failed for now is passed on; the close stands", async () => {
    for (const launch of ["pending", "failed"] as const) {
      // No signature: the sale was closed already.
      const run = await closeWith([prepared(FIRST), closed(launch)]);
      expect(run.outcome).toEqual({ status: "closed", launch });
    }
  });

  test("where Bench's answer leaves the close open, it asks again after 5 seconds with the same signed close, and never signs again", async () => {
    for (const [what, answer, deps] of [
      ["still on its way (202)", onItsWay(), {}],
      [
        "another relay of the member's at it",
        refusal(409, "close_pending"),
        {},
      ],
      ["the network failed", refusal(502, "send_failed"), {}],
      ["Bench not available", refusal(503, "unavailable"), {}],
      ["a lost answer", "lost", {}],
      ["no answer in time", "silent", { timeouts: { relayMs: 10 } }],
      ["an answer that isn't JSON", { status: 200, body: "not json" }, {}],
      [
        "an answer without a launch",
        { status: 200, body: { status: "closed" } },
        {},
      ],
      [
        "an answer that isn't closed",
        { status: 200, body: { status: "done", launch: "launched" } },
        {},
      ],
      ["an error without a body", { status: 502, body: "Bad Gateway" }, {}],
    ] as Array<[string, Answer, CloseSaleClientDeps]>) {
      const run = await closeWith(
        [prepared(FIRST), answer, closed("launched", "sig1")],
        deps
      );
      expect([what, run.outcome]).toEqual([
        what,
        { status: "closed", signature: "sig1", launch: "launched" },
      ]);
      expect(run.signed).toEqual([FIRST]);
      expect(run.relayed).toEqual([`${FIRST}+signed`, `${FIRST}+signed`]);
      expect(run.time.slept).toEqual([CLOSE_ASK_AGAIN_MS]);
      // One round of stages: asking again is the same confirmation.
      expect(run.stages).toEqual(ROUND);
    }
    expect(CLOSE_ASK_AGAIN_MS).toBe(5_000);
  });

  test("it asks again for as long as the answers leave the close open", async () => {
    const run = await closeWith([
      prepared(FIRST),
      onItsWay(45_000),
      refusal(409, "close_pending"),
      refusal(502, "send_failed"),
      refusal(503, "unavailable"),
      "lost",
      onItsWay(),
      closed("pending", "sig1"),
    ]);
    expect(run.outcome).toEqual({
      status: "closed",
      signature: "sig1",
      launch: "pending",
    });
    expect(run.signed).toEqual([FIRST]);
    expect(run.relayed).toEqual(Array(7).fill(`${FIRST}+signed`));
    expect(run.time.slept).toEqual(Array(6).fill(CLOSE_ASK_AGAIN_MS));
  });

  test("a close that ran out before a block took it can never land: a new one is prepared, checked and signed", async () => {
    const run = await closeWith([
      prepared(FIRST),
      refusal(409, "expired"),
      prepared(SECOND),
      onItsWay(),
      refusal(409, "expired"),
      prepared(THIRD),
      closed("launched", "sig3"),
    ]);
    expect(run.outcome).toEqual({
      status: "closed",
      signature: "sig3",
      launch: "launched",
    });
    expect(run.signed).toEqual([FIRST, SECOND, THIRD]);
    expect(run.relayed).toEqual([
      `${FIRST}+signed`,
      `${SECOND}+signed`,
      `${SECOND}+signed`,
      `${THIRD}+signed`,
    ]);
    // Each with the last valid block height prepare answered with that very
    // close, which the relay sends it until (the second review's H-17).
    expect(run.relayedHeights).toEqual(["1000", "2000", "2000", "3000"]);
    // Each close goes through the stages again.
    expect(run.stages).toEqual([...ROUND, ...ROUND, ...ROUND]);
  });

  test("it gives up once the third close ran out", async () => {
    const run = await closeWith([
      prepared(FIRST),
      refusal(409, "expired"),
      prepared(SECOND),
      refusal(409, "expired"),
      prepared(THIRD),
      refusal(409, "expired"),
      prepared(FIRST),
      closed(),
    ]);
    expect(run.error).toBeInstanceOf(CloseSaleRequestError);
    expect(run.error).toMatchObject({ code: "expired", status: 409 });
    expect(run.signed).toEqual([FIRST, SECOND, THIRD]);
    expect(run.calls).toHaveLength(6);
    expect(CLOSE_MAX_ATTEMPTS).toBe(3);
  });

  test("each new close is held to the same check before it is signed: a wrong one is never signed", async () => {
    for (const wrong of [
      await preparedClose({ benchPayer: OTHER, blockhash: blockhashOf(2) }),
      await preparedClose({ owner: OTHER, blockhash: blockhashOf(2) }),
    ]) {
      const run = await closeWith([
        prepared(FIRST),
        refusal(409, "expired"),
        prepared(wrong),
      ]);
      expect(run.error).toMatchObject({ code: "wrong_transaction" });
      expect(run.signed).toEqual([FIRST]);
      expect(run.calls).toHaveLength(3);
      expect(run.stages).toEqual([...ROUND, "preparing"]);
    }
  });

  test("a new close refused because the sale is closed already: the last signed close is asked about once more, and the relay's answer is the outcome", async () => {
    // An earlier close landed after all, or another of the member's did:
    // the relay finds the sale closed and starts the launch.
    const run = await closeWith([
      prepared(FIRST),
      refusal(409, "expired"),
      refusal(409, "sale_not_open"),
      closed("launched"),
    ]);
    expect(run.outcome).toEqual({ status: "closed", launch: "launched" });
    expect(run.signed).toEqual([FIRST]);
    expect(run.paths).toEqual(["prepare", "relay", "prepare", "relay"]);
    expect(run.relayed).toEqual([`${FIRST}+signed`, `${FIRST}+signed`]);
    expect(run.stages).toEqual([...ROUND, "preparing", "confirming"]);

    // An answer that leaves it open is asked about again, the same way.
    const again = await closeWith([
      prepared(FIRST),
      refusal(409, "expired"),
      prepared(SECOND),
      refusal(409, "expired"),
      refusal(409, "sale_not_open"),
      onItsWay(),
      closed("pending"),
    ]);
    expect(again.outcome).toEqual({ status: "closed", launch: "pending" });
    expect(again.signed).toEqual([FIRST, SECOND]);
    expect(again.relayed.slice(2)).toEqual([
      `${SECOND}+signed`,
      `${SECOND}+signed`,
    ]);

    // A refusal there is the outcome too: nothing is prepared again.
    const refused = await closeWith([
      prepared(FIRST),
      refusal(409, "expired"),
      refusal(409, "sale_not_open"),
      refusal(429, "rate_limited"),
    ]);
    expect(refused.error).toMatchObject({ code: "rate_limited", status: 429 });
    expect(refused.calls).toHaveLength(4);
  });

  test("a new close refused because the sale is closed already, while the relay still calls the last one run out: its node hasn't seen the close yet, and the sale is closed", async () => {
    const run = await closeWith([
      prepared(FIRST),
      refusal(409, "expired"),
      refusal(409, "sale_not_open"),
      refusal(409, "expired"),
    ]);
    expect(run.error).toBeInstanceOf(CloseSaleRequestError);
    expect(run.error).toMatchObject({ code: "sale_not_open", status: 409 });
    // Nothing is prepared or signed again: the sale is closed.
    expect(run.signed).toEqual([FIRST]);
    expect(run.paths).toEqual(["prepare", "relay", "prepare", "relay"]);
    expect(run.relayed).toEqual([`${FIRST}+signed`, `${FIRST}+signed`]);
    expect(run.stages).toEqual([...ROUND, "preparing", "confirming"]);
  });

  test("a sale closed already before anything was signed is just that: nothing is sent", async () => {
    const run = await closeWith([refusal(409, "sale_not_open")]);
    expect(run.error).toMatchObject({ code: "sale_not_open", status: 409 });
    expect(run.signed).toEqual([]);
    expect(run.paths).toEqual(["prepare"]);
  });

  test("the whole close stops after 5 minutes: where no clear answer came by then, it is not_confirmed", async () => {
    // Every answer takes 45 seconds and leaves the close open.
    const run = await closeWith((call) =>
      call.path.endsWith("prepare") ? prepared(FIRST) : onItsWay(45_000)
    );
    expect(run.error).toBeInstanceOf(CloseSaleRequestError);
    expect(run.error).toMatchObject({ code: "not_confirmed", status: 0 });
    expect(run.signed).toEqual([FIRST]);
    // Asked at 0, 50, 100, 150, 200 and 250 seconds.
    expect(run.relayed).toEqual(Array(6).fill(`${FIRST}+signed`));
    expect(run.time.elapsed()).toBe(CLOSE_TOTAL_TIMEOUT_MS);
    expect(CLOSE_TOTAL_TIMEOUT_MS).toBe(300_000);

    // The last wait ends at the deadline, not after it.
    const late = await closeWith(
      (call) =>
        call.path.endsWith("prepare") ? prepared(FIRST) : onItsWay(97_000),
      { timeouts: { totalMs: 200_000 } }
    );
    expect(late.error).toMatchObject({ code: "not_confirmed" });
    expect(late.time.slept).toEqual([5_000, 1_000]);
    expect(late.time.elapsed()).toBe(200_000);
  });

  test("a request to the relay never runs past the end of the whole close", async () => {
    // Without that limit, a relay that doesn't answer would hold the close
    // for its own 190 seconds.
    const run = await closeWith([prepared(FIRST), "silent"], {
      timeouts: { totalMs: 20 },
    });
    expect(run.error).toMatchObject({ code: "not_confirmed", status: 0 });
    expect(run.relayed).toEqual([`${FIRST}+signed`]);
  });

  test("each request's own time limit: 30 seconds to prepare, 190 for each request to the relay, and never past the end of the whole close", async () => {
    const limits = spyOn(AbortSignal, "timeout");
    try {
      const run = await closeWith([
        prepared(FIRST),
        onItsWay(150_000),
        onItsWay(100_000),
        closed(),
      ]);
      expect(run.outcome).toEqual({ status: "closed", launch: "launched" });
      // Then 145 seconds were left, then 40.
      expect(limits.mock.calls.map(([ms]) => ms)).toEqual([
        30_000, 190_000, 145_000, 40_000,
      ]);
    } finally {
      limits.mockRestore();
    }
    expect([CLOSE_PREPARE_TIMEOUT_MS, CLOSE_RELAY_TIMEOUT_MS]).toEqual([
      30_000, 190_000,
    ]);
  });

  test("the time is up before a new close could be sent: the last one ran out, and that is the outcome", async () => {
    const run = await closeWith([
      prepared(FIRST),
      refusal(409, "expired", undefined, 300_000),
      prepared(SECOND),
      closed(),
    ]);
    expect(run.error).toMatchObject({ code: "expired", status: 409 });
    expect(run.signed).toEqual([FIRST]);
    expect(run.paths).toEqual(["prepare", "relay"]);

    // Or while the new one is prepared: its prepare gets what is left.
    const cut = await closeWith([
      prepared(FIRST),
      refusal(409, "expired", undefined, 299_990),
      { timesOut: 10 },
    ]);
    expect(cut.error).toMatchObject({ code: "expired", status: 409 });
    expect(cut.signed).toEqual([FIRST]);
    expect(cut.paths).toEqual(["prepare", "relay", "prepare"]);
  });

  test("a close that landed and that the program refused (close_failed) isn't tried again, not even after an answer that left it open", async () => {
    for (const answers of [
      [prepared(FIRST), refusal(409, "close_failed")],
      [prepared(FIRST), onItsWay(), refusal(409, "close_failed")],
    ]) {
      const run = await closeWith(answers);
      expect(run.error).toMatchObject({ code: "close_failed", status: 409 });
      expect(run.signed).toEqual([FIRST]);
      expect(run.calls).toHaveLength(answers.length);
    }
  });

  test("any other refusal of the relay isn't tried again, and its logs come along", async () => {
    for (const [status, code, logs] of [
      [422, "simulation_failed", ["Program log: refused"]],
      [429, "rate_limited", undefined],
      [400, "bad_transaction", undefined],
      [409, "empty_sale", undefined],
      [401, "signed_out", undefined],
    ] as Array<[number, string, string[] | undefined]>) {
      const run = await closeWith([
        prepared(FIRST),
        refusal(status, code, logs),
      ]);
      expect(run.error).toBeInstanceOf(CloseSaleRequestError);
      expect(run.error).toMatchObject({
        code,
        status,
        message: `refused: ${code}`,
        logs,
      });
      expect(run.calls).toHaveLength(2);
      expect(run.time.slept).toEqual([]);
    }
  });

  test("after an answer that left the close open, a refusal doesn't say what became of it: not_confirmed", async () => {
    for (const answer of ["lost", onItsWay(), refusal(502, "send_failed")]) {
      const run = await closeWith([
        prepared(FIRST),
        answer as Answer,
        refusal(429, "rate_limited"),
      ]);
      expect(run.error).toMatchObject({ code: "not_confirmed", status: 0 });
      expect(run.signed).toEqual([FIRST]);
      expect(run.calls).toHaveLength(3);
    }
  });

  test("Bench's refusals at prepare arrive with their code, and nothing is signed", async () => {
    const run = await closeWith([refusal(409, "empty_sale")]);
    expect(run.error).toBeInstanceOf(CloseSaleRequestError);
    expect(run.error).toMatchObject({
      code: "empty_sale",
      status: 409,
      message: "refused: empty_sale",
    });
    expect(run.signed).toEqual([]);
    expect(run.calls).toHaveLength(1);
  });

  test("a signing failure stops before the relay", async () => {
    const run = await closeWith([prepared(FIRST)], {
      signTransaction: () => Promise.reject(new Error("no session")),
    });
    expect(run.error).toBeInstanceOf(Error);
    expect((run.error as Error).message).toBe("no session");
    expect(run.calls).toHaveLength(1);
  });

  test("a prepare answer without a transaction, or without its last valid block height as a whole number, is an error, before anything is signed", async () => {
    for (const body of [
      "not json",
      {},
      { transaction: 7 },
      null,
      { transaction: FIRST },
      { transaction: FIRST, lastValidBlockHeight: 1000 },
      { transaction: FIRST, lastValidBlockHeight: "-1" },
      { transaction: FIRST, lastValidBlockHeight: "1e3" },
    ]) {
      const run = await closeWith([{ status: 200, body }]);
      expect(run.error).toMatchObject({ code: "request_failed", status: 0 });
      expect(run.signed).toEqual([]);
      expect(run.calls).toHaveLength(1);
    }
  });

  test("a prepare that hangs or fails ends, and nothing is signed", async () => {
    for (const answer of ["silent", "lost"] as const) {
      const run = await closeWith([answer], { timeouts: { prepareMs: 10 } });
      expect(run.error).toBeInstanceOf(CloseSaleRequestError);
      expect(run.error).toMatchObject({
        code: "request_failed",
        status: 0,
        message: "Bench didn't answer",
      });
      expect(run.signed).toEqual([]);
      expect(run.calls).toHaveLength(1);
      // Each request carries its own time limit.
      expect(run.calls[0].init.signal).toBeDefined();
    }
  });

  test("without a signer of its own it refuses a transaction it can't read, before any signing session", async () => {
    const time = fakeClock();
    const { fetch, calls } = fakeFetch([prepared("not a transaction")], time);
    await expect(
      closeTrustedSale(ASKED, { fetch, clock: time.clock })
    ).rejects.toMatchObject({ code: "bad_transaction" });
    expect(calls).toHaveLength(1);
  });
});
