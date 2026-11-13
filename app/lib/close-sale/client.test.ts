import { describe, expect, test } from "bun:test";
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
  closeTrustedSale,
  CloseSaleRequestError,
  resumeCloseSale,
  type CloseSaleStage,
  type FetchLike,
} from "./client";
import { closeNonceAddresses } from "./nonce-accounts";
import {
  buildCloseSaleTransaction,
  CLOSE_SALE_BUDGET,
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
} from "./transactions";

type Call = { path: string; init: RequestInit; body: unknown };

/** A fetch answering each call in turn, recording it. */
function fakeFetch(
  answers: Array<{ status: number; body: unknown } | "silent">
) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(String(init.body)) });
    const answer = answers[calls.length - 1];
    // Never answers: only the call's own time limit ends it.
    if (answer === "silent")
      return new Promise<Response>((_resolve, reject) =>
        init.signal?.addEventListener("abort", () =>
          reject(init.signal!.reason)
        )
      );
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

const refusal = (status: number, code: string, logs?: string[]) => ({
  status,
  body: { error: { code, message: `refused: ${code}`, ...(logs && { logs }) } },
});

/** An address of 32 equal bytes. */
const addressOf = (byte: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(byte));

const WALLET = addressOf(1);
/** Bench's payer, as the program's global settings name it. */
const BENCH_PAYER = addressOf(2);
const OTHER = addressOf(4);
/** One of Bench's payer's own nonce accounts, and one of another key's. */
const [NONCE_ACCOUNT, SECOND_NONCE_ACCOUNT] = (
  await closeNonceAddresses(BENCH_PAYER)
).slice(3, 5);
const [OTHER_NONCE_ACCOUNT] = await closeNonceAddresses(OTHER);
const SYSTEM = address("11111111111111111111111111111111");
const nonceOf = (byte: number) => addressOf(100 + byte) as string as Nonce;

/** The close Bench's prepare builds for the member, with empty signatures. */
async function preparedClose(
  of: {
    owner?: Address;
    benchPayer?: Address;
    nonceAccount?: Address;
    nonce?: Nonce;
    config?: typeof CLOSE_SALE_BUDGET;
  } = {}
): Promise<string> {
  return getBase64EncodedWireTransaction(
    await buildCloseSaleTransaction({
      benchPayer: of.benchPayer ?? BENCH_PAYER,
      owner: of.owner ?? WALLET,
      nonceAccount: of.nonceAccount ?? NONCE_ACCOUNT,
      nonce: of.nonce ?? nonceOf(1),
      config: of.config ?? CLOSE_SALE_BUDGET,
    })
  );
}

/** A close put together by hand, so a test can change one part of it. */
async function closeMadeOf(parts: {
  close?: Instruction;
  extra?: Instruction;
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
      parts.extra ? appendTransactionMessageInstruction(parts.extra, m) : m,
    (m) =>
      setTransactionMessageLifetimeUsingDurableNonce(
        {
          nonce: nonceOf(1),
          nonceAccountAddress: NONCE_ACCOUNT,
          nonceAuthorityAddress: parts.nonceAuthority ?? BENCH_PAYER,
        },
        m
      ),
    (m) => setTransactionMessageConfig(CLOSE_SALE_BUDGET, m)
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

const FIRST = await preparedClose({ nonce: nonceOf(1) });
const SECOND = await preparedClose({ nonce: nonceOf(2) });
const THIRD = await preparedClose({
  nonceAccount: SECOND_NONCE_ACCOUNT,
  nonce: nonceOf(3),
});

const ASKED = { wallet: WALLET, benchPayer: BENCH_PAYER };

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

describe("what the member's browser signs", () => {
  test("the close Bench prepares for the member's own wallet is taken", async () => {
    expect(await checkPreparedClose(FIRST, ASKED)).toBe(WALLET);
    // Bench chooses which of its nonce accounts, and the value: any will do.
    expect(await checkPreparedClose(THIRD, ASKED)).toBe(WALLET);
  });

  const refusedAs = async (wire: string, code: string, why?: string) => {
    const error = await checkPreparedClose(wire, ASKED).catch(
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

  test("a close another key would pay for, as the nonce's authority, is refused, also on that key's own nonce account: it could send it whenever it liked", async () => {
    // The review's case: everything as Bench builds it, but for the key.
    await refusedAs(
      await preparedClose({
        benchPayer: OTHER,
        nonceAccount: OTHER_NONCE_ACCOUNT,
      }),
      "wrong_transaction",
      "another key than Bench's payer"
    );
    await refusedAs(
      await preparedClose({ benchPayer: OTHER }),
      "wrong_transaction",
      "another key than Bench's payer"
    );
    // The payer is the one this browser read from the chain, whatever the
    // close names: Bench's payer's own close is refused to a page that read
    // another.
    const error = await checkPreparedClose(FIRST, {
      wallet: WALLET,
      benchPayer: OTHER,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "wrong_transaction" });
    expect((error as Error).message).toContain(
      "another key than Bench's payer"
    );
  });

  test("a nonce account that isn't one of Bench's payer's own is refused", async () => {
    for (const nonceAccount of [OTHER_NONCE_ACCOUNT, OTHER, addressOf(9)])
      await refusedAs(
        await preparedClose({ nonceAccount }),
        "wrong_transaction",
        "nonce account isn't one of Bench's"
      );
    // The pool's last account is Bench's; there is none beyond it.
    const pool = await closeNonceAddresses(BENCH_PAYER);
    expect(
      await checkPreparedClose(
        await preparedClose({ nonceAccount: pool[31] }),
        ASKED
      )
    ).toBe(WALLET);
  });

  test("anything added to the close is refused: a transfer from the member's wallet", async () => {
    await refusedAs(
      await closeMadeOf({ extra: transferOf(WALLET, OTHER, 1_000_000_000n) }),
      "wrong_transaction",
      "exactly the nonce's advance and close_sale"
    );
  });

  test("a close_sale of another program, or with other data, is refused", async () => {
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
    // And one that names another token state than the member's own.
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
  });

  test("a nonce whose authority is the member's wallet is refused", async () => {
    await refusedAs(
      await closeMadeOf({ nonceAuthority: WALLET }),
      "wrong_transaction",
      "differs"
    );
  });

  test("a budget other than the one every close states is refused", async () => {
    for (const config of [
      { ...CLOSE_SALE_BUDGET, priorityFeeLamports: 1n },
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

  test("a close without the nonce, or one that isn't version 1, is refused", async () => {
    const close = await getCloseSaleInstructionAsync({
      owner: createNoopSigner(WALLET),
    });
    const lifetime = {
      blockhash: addressOf(9) as string as Blockhash,
      lastValidBlockHeight: 100n,
    };
    const withBlockhash = pipe(
      createTransactionMessage({ version: 1 }),
      (m) =>
        setTransactionMessageFeePayerSigner(createNoopSigner(BENCH_PAYER), m),
      (m) => appendTransactionMessageInstruction(close, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
      (m) => setTransactionMessageConfig(CLOSE_SALE_BUDGET, m)
    );
    await refusedAs(
      getBase64EncodedWireTransaction(compileTransaction(withBlockhash)),
      "wrong_transaction",
      "exactly the nonce's advance and close_sale"
    );
    const legacy = pipe(
      createTransactionMessage({ version: 0 }),
      (m) =>
        setTransactionMessageFeePayerSigner(createNoopSigner(BENCH_PAYER), m),
      (m) => appendTransactionMessageInstruction(close, m),
      (m) =>
        setTransactionMessageLifetimeUsingDurableNonce(
          {
            nonce: nonceOf(1),
            nonceAccountAddress: NONCE_ACCOUNT,
            nonceAuthorityAddress: BENCH_PAYER,
          },
          m
        )
    );
    await refusedAs(
      getBase64EncodedWireTransaction(compileTransaction(legacy)),
      "wrong_transaction",
      "version 1"
    );
  });

  test("bytes that aren't a transaction are refused as unreadable", async () => {
    for (const wire of ["not a transaction", "", "AAAA"])
      await refusedAs(wire, "bad_transaction");
  });

  test("a close for a program at another address is taken where that program is asked for", async () => {
    const elsewhere = getBase64EncodedWireTransaction(
      await buildCloseSaleTransaction({
        benchPayer: BENCH_PAYER,
        owner: WALLET,
        nonceAccount: NONCE_ACCOUNT,
        nonce: nonceOf(1),
        config: CLOSE_SALE_BUDGET,
        programAddress: OTHER,
      })
    );
    expect(await checkPreparedClose(elsewhere, ASKED, OTHER)).toBe(WALLET);
    await refusedAs(elsewhere, "wrong_transaction", "differs");
    expect(BENCH_PROGRAM_ADDRESS).not.toBe(OTHER);
  });
});

describe("the close-sale client", () => {
  test("prepare, one signature, relay: closed and launched", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      {
        status: 200,
        body: { status: "closed", signature: "sig1", launch: "launched" },
      },
    ]);
    const signer = fakeSigner();
    const stages: CloseSaleStage[] = [];
    const result = await closeTrustedSale(ASKED, {
      fetch,
      ...signer,
      onStage: (stage) => stages.push(stage),
    });
    expect(result).toEqual({
      status: "closed",
      signature: "sig1",
      launch: "launched",
    });
    expect(signer.signed).toEqual([FIRST]);
    expect(stages).toEqual(["preparing", "signing", "confirming"]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/close-sale/prepare",
      "/api/close-sale/relay",
    ]);
    // The sale is the member's own: prepare names nothing.
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].body).toEqual({});
    expect(calls[1].body).toEqual({ transaction: `${FIRST}+signed` });
  });

  test("a prepared transaction that isn't the member's own close is never signed or relayed", async () => {
    for (const wire of [
      await preparedClose({ owner: OTHER }),
      await closeMadeOf({ extra: transferOf(WALLET, OTHER, 1n) }),
    ]) {
      const { fetch, calls } = fakeFetch([
        { status: 200, body: { transaction: wire } },
      ]);
      const signer = fakeSigner();
      const stages: CloseSaleStage[] = [];
      await expect(
        closeTrustedSale(ASKED, {
          fetch,
          ...signer,
          onStage: (stage) => stages.push(stage),
        })
      ).rejects.toMatchObject({ code: "wrong_transaction" });
      expect(signer.signed).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(stages).toEqual(["preparing"]);
    }
  });

  test("a launch that is still on its way or failed for now is passed on; the close stands", async () => {
    for (const launch of ["pending", "failed"] as const) {
      const { fetch } = fakeFetch([
        { status: 200, body: { transaction: FIRST } },
        // No signature: the sale was closed already.
        { status: 200, body: { status: "closed", launch } },
      ]);
      expect(await closeTrustedSale(ASKED, { fetch, ...fakeSigner() })).toEqual(
        { status: "closed", launch }
      );
    }
  });

  test("a close that is still on its way comes back with the signed transaction, to ask again", async () => {
    const { fetch } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      { status: 202, body: { status: "pending", signature: "sig1" } },
    ]);
    const result = await closeTrustedSale(ASKED, { fetch, ...fakeSigner() });
    expect(result).toEqual({
      status: "pending",
      signature: "sig1",
      transaction: `${FIRST}+signed`,
    });
  });

  test("resume asks again with the same signed transaction: no prepare and no signature", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 202, body: { status: "pending", signature: "sig1" } },
      {
        status: 200,
        body: { status: "closed", signature: "sig1", launch: "launched" },
      },
    ]);
    expect(await resumeCloseSale("signed", { fetch })).toEqual({
      status: "pending",
      signature: "sig1",
      transaction: "signed",
    });
    expect(await resumeCloseSale("signed", { fetch })).toEqual({
      status: "closed",
      signature: "sig1",
      launch: "launched",
    });
    expect(calls.map((call) => [call.path, call.body])).toEqual([
      ["/api/close-sale/relay", { transaction: "signed" }],
      ["/api/close-sale/relay", { transaction: "signed" }],
    ]);
  });

  test("a close prepared again after a nonce another close took is held to the same check: a wrong one is never signed", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      refusal(409, "nonce_taken"),
      {
        status: 200,
        body: {
          transaction: await preparedClose({
            benchPayer: OTHER,
            nonceAccount: OTHER_NONCE_ACCOUNT,
          }),
        },
      },
    ]);
    const signer = fakeSigner();
    await expect(
      closeTrustedSale(ASKED, { fetch, ...signer })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    expect(signer.signed).toEqual([FIRST]);
    expect(calls).toHaveLength(3);
  });

  test("a nonce another close took, or one that moved on, is prepared and signed again", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      refusal(409, "nonce_taken"),
      { status: 200, body: { transaction: SECOND } },
      refusal(409, "stale_nonce"),
      { status: 200, body: { transaction: THIRD } },
      {
        status: 200,
        body: { status: "closed", signature: "sig3", launch: "launched" },
      },
    ]);
    const signer = fakeSigner();
    const stages: CloseSaleStage[] = [];
    const result = await closeTrustedSale(ASKED, {
      fetch,
      ...signer,
      onStage: (stage) => stages.push(stage),
    });
    expect(result).toEqual({
      status: "closed",
      signature: "sig3",
      launch: "launched",
    });
    expect(signer.signed).toEqual([FIRST, SECOND, THIRD]);
    expect(calls).toHaveLength(6);
    expect(calls[5].body).toEqual({ transaction: `${THIRD}+signed` });
    // Each attempt goes through the stages again.
    const round: CloseSaleStage[] = ["preparing", "signing", "confirming"];
    expect(stages).toEqual([...round, ...round, ...round]);
  });

  test("it gives up after three attempts", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      refusal(409, "nonce_taken"),
      { status: 200, body: { transaction: SECOND } },
      refusal(409, "nonce_taken"),
      { status: 200, body: { transaction: THIRD } },
      refusal(409, "nonce_taken"),
    ]);
    await expect(
      closeTrustedSale(ASKED, { fetch, ...fakeSigner() })
    ).rejects.toMatchObject({ code: "nonce_taken", status: 409 });
    expect(calls).toHaveLength(6);
  });

  test("Bench's refusals arrive with their code, and nothing is signed after a refused prepare", async () => {
    const { fetch, calls } = fakeFetch([refusal(409, "empty_sale")]);
    const signer = fakeSigner();
    const error = await closeTrustedSale(ASKED, { fetch, ...signer }).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(CloseSaleRequestError);
    expect(error).toMatchObject({
      code: "empty_sale",
      status: 409,
      message: "refused: empty_sale",
      signedClose: undefined,
    });
    expect(signer.signed).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("any other refusal of the relay isn't retried, and its logs come along", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      refusal(422, "simulation_failed", ["Program log: refused"]),
    ]);
    const error = await closeTrustedSale(ASKED, {
      fetch,
      ...fakeSigner(),
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
      // Refused before it was sent: nothing is on its way.
      signedClose: undefined,
    });
    expect(calls).toHaveLength(2);

    // A close of theirs that is on its way already isn't started twice.
    const pending = fakeFetch([refusal(409, "close_pending")]);
    await expect(
      closeTrustedSale(ASKED, { fetch: pending.fetch, ...fakeSigner() })
    ).rejects.toMatchObject({ code: "close_pending" });
    expect(pending.calls).toHaveLength(1);
  });

  test("a signing failure stops before the relay", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
    ]);
    await expect(
      closeTrustedSale(ASKED, {
        fetch,
        signTransaction: () => Promise.reject(new Error("no session")),
      })
    ).rejects.toThrow("no session");
    expect(calls).toHaveLength(1);
  });

  test("a prepare answer without a transaction is an error, before anything is signed", async () => {
    for (const body of ["not json", {}, { transaction: 7 }, null]) {
      const { fetch, calls } = fakeFetch([{ status: 200, body }]);
      const signer = fakeSigner();
      await expect(
        closeTrustedSale(ASKED, { fetch, ...signer })
      ).rejects.toMatchObject({ code: "request_failed", status: 0 });
      expect(signer.signed).toEqual([]);
      expect(calls).toHaveLength(1);
    }
  });

  test("a relay answer that can't be read is an error, not a success, and keeps the signed close", async () => {
    for (const body of [
      "not json",
      {},
      { status: "closed" },
      { status: "closed", launch: "soon" },
      { status: "pending" },
      { status: "done", signature: "sig1", launch: "launched" },
    ]) {
      const { fetch } = fakeFetch([{ status: 200, body }]);
      await expect(resumeCloseSale("signed", { fetch })).rejects.toMatchObject({
        code: "request_failed",
        signedClose: "signed",
      });
    }
    // A relay that failed in a way it didn't expect may have sent it.
    const unexpected = fakeFetch([
      { status: 502, body: { error: { code: "send_failed", message: "x" } } },
    ]);
    await expect(
      resumeCloseSale("signed", { fetch: unexpected.fetch })
    ).rejects.toMatchObject({ code: "send_failed", signedClose: "signed" });
    // An error without a body still names its status, and the close may
    // be on its way.
    const { fetch } = fakeFetch([{ status: 502, body: "Bad Gateway" }]);
    await expect(resumeCloseSale("signed", { fetch })).rejects.toMatchObject({
      code: "request_failed",
      status: 502,
      message: "Bench answered 502",
      signedClose: "signed",
    });
  });

  test("a request that hangs ends: a prepare without anything sent, a relay with the signed close", async () => {
    const unprepared = fakeFetch(["silent"]);
    const signer = fakeSigner();
    const first = await closeTrustedSale(ASKED, {
      fetch: unprepared.fetch,
      ...signer,
      timeouts: { prepareMs: 10 },
    }).catch((caught: unknown) => caught);
    expect(first).toBeInstanceOf(CloseSaleRequestError);
    expect(first).toMatchObject({
      code: "request_failed",
      status: 0,
      message: "Bench didn't answer",
      signedClose: undefined,
    });
    expect(signer.signed).toEqual([]);

    const unrelayed = fakeFetch([
      { status: 200, body: { transaction: FIRST } },
      "silent",
    ]);
    const second = await closeTrustedSale(ASKED, {
      fetch: unrelayed.fetch,
      ...fakeSigner(),
      timeouts: { relayMs: 10 },
    }).catch((caught: unknown) => caught);
    expect(second).toMatchObject({
      code: "request_failed",
      status: 0,
      signedClose: `${FIRST}+signed`,
    });
    expect((second as Error).message).toContain("may be on its way");
    // Each request carries its own time limit.
    expect(unrelayed.calls.every((call) => call.init.signal)).toBe(true);

    // And asking again about it ends the same way.
    const resumed = fakeFetch(["silent"]);
    await expect(
      resumeCloseSale("signed", {
        fetch: resumed.fetch,
        timeouts: { relayMs: 10 },
      })
    ).rejects.toMatchObject({ code: "request_failed", signedClose: "signed" });
  });

  test("without a signer of its own it refuses a transaction it can't read, before any signing session", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "not a transaction" } },
    ]);
    await expect(closeTrustedSale(ASKED, { fetch })).rejects.toMatchObject({
      code: "bad_transaction",
    });
    expect(calls).toHaveLength(1);
  });
});
