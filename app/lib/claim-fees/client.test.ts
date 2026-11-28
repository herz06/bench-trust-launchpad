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
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { buildClaimFeesTransactionFor } from "../amm/fees";
import {
  dlmmPoolAccountsOf,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import {
  buildDlmmClaimFeesInstruction,
  DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import { CLAIM_ACCOUNTS } from "../dlmm/test-instructions";
import {
  checkPreparedClaim,
  claimFees,
  ClaimFeesRequestError,
  type ClaimFeesStage,
  type FetchLike,
} from "./client";

type Call = { path: string; init: RequestInit; body: unknown };

/**
 * A fetch answering each call in turn, recording it. An answer of
 * "unreachable" rejects; "silent" never answers, so only the call's own time
 * limit ends it.
 */
function fakeFetch(
  answers: Array<{ status: number; body: unknown } | "unreachable" | "silent">
) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(String(init.body)) });
    const answer = answers[calls.length - 1];
    if (answer === "unreachable") throw new TypeError("Failed to fetch");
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

/** A recorded token's pool on DLMM Pro: its accounts as its DLMM Pro record names them. */
const poolAccountsOf = (name: string): Promise<DlmmPoolAccounts> => {
  const token = vectors.tokens.find((recorded) => recorded.name === name)!;
  return dlmmPoolAccountsOf({
    pool: address(token.pool),
    oracle: address(token.oracle),
    reserveX: address(token.reserveX),
    reserveY: address(token.reserveY),
    position: address(token.position),
    positionNftAccount: address(token.positionNftAccount),
    tickArrayLower: address(token.floorTickArray),
    tickArrayUpper: address(token.topTickArray),
  });
};

const WALLET = addressOf(1);
const BENCH_PAYER = addressOf(2);
const MINT = addressOf(3);
const ACCOUNTS = await poolAccountsOf("life");
const POOL = ACCOUNTS.pool;
/** Another token's pool, with all its own accounts. */
const OTHER_ACCOUNTS = await poolAccountsOf("thin");
const OTHER = addressOf(5);
const SYSTEM = address("11111111111111111111111111111111");
const LIFETIME = {
  blockhash: addressOf(9) as string as Blockhash,
  lastValidBlockHeight: 100n,
};

/** What the member's page read from the chain: their wallet, their token, its pool and the pool's accounts, and Bench's payer as the program's settings name it. */
const ASKED = {
  wallet: WALLET,
  mint: MINT,
  pool: POOL,
  dlmm: ACCOUNTS,
  benchPayer: BENCH_PAYER,
};

/** The claim Bench's prepare builds for the member, with empty signatures. */
async function preparedClaim(
  of: {
    owner?: Address;
    benchPayer?: Address;
    mint?: Address;
    /** The pool's accounts the claim names; default: the token's own. */
    accounts?: DlmmPoolAccounts;
    programAddress?: Address;
  } = {}
): Promise<string> {
  const mint = of.mint ?? MINT;
  const accounts = of.accounts ?? ACCOUNTS;
  return getBase64EncodedWireTransaction(
    await buildClaimFeesTransactionFor(
      {
        benchPayer: of.benchPayer ?? BENCH_PAYER,
        owner: of.owner ?? WALLET,
        venue: { amm: "dlmm", mint, pool: accounts.pool },
        dlmm: accounts,
        lifetime: LIFETIME,
      },
      of.programAddress
    )
  );
}

/** `dlmm_claim_fees` of the member's own token, paid by Bench's payer. */
const ownClaim = () =>
  buildDlmmClaimFeesInstruction({
    payer: BENCH_PAYER,
    owner: WALLET,
    mint: MINT,
    accounts: ACCOUNTS,
  });

/** A claim put together by hand, so a test can change one part of it. */
async function claimMadeOf(
  parts: {
    claim?: Instruction;
    extra?: Instruction;
    config?: Parameters<typeof setTransactionMessageConfig>[0];
  } = {}
): Promise<string> {
  const claim = parts.claim ?? (await ownClaim());
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(createNoopSigner(BENCH_PAYER), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
    (m) => appendTransactionMessageInstruction(claim, m),
    (m) =>
      parts.extra ? appendTransactionMessageInstruction(parts.extra, m) : m,
    (m) =>
      setTransactionMessageConfig(
        parts.config ?? {
          computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit:
            DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        },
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

const UNSIGNED = await preparedClaim();

const prepared = (
  payout: unknown = { owner: "6000001", bench: "6000000" },
  transaction: string = UNSIGNED
) => ({
  status: 200,
  body: { transaction, payout },
});

const claimed = { status: 200, body: { status: "claimed", signature: "sig1" } };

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
  test("the claim Bench prepares for the member's own token is taken", async () => {
    expect(await checkPreparedClaim(UNSIGNED, ASKED)).toBe(WALLET);
    // The blockhash is Bench's to choose.
    expect(await checkPreparedClaim(await claimMadeOf(), ASKED)).toBe(WALLET);
  });

  const refusedAs = async (wire: string, code: string, why?: string) => {
    const error = await checkPreparedClaim(wire, ASKED).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(ClaimFeesRequestError);
    expect(error).toMatchObject({ code, status: 0 });
    if (why) expect((error as Error).message).toContain(why);
  };

  test("another wallet's claim is refused", async () => {
    await refusedAs(
      await preparedClaim({ owner: OTHER }),
      "wrong_transaction",
      "another wallet"
    );
  });

  test("a claim from another token or another pool is refused", async () => {
    await refusedAs(
      await preparedClaim({ mint: OTHER }),
      "wrong_transaction",
      "differs"
    );
    await refusedAs(
      await preparedClaim({ accounts: OTHER_ACCOUNTS }),
      "wrong_transaction",
      "differs"
    );
  });

  test("anything added to the claim is refused: a transfer from the member's wallet", async () => {
    await refusedAs(
      await claimMadeOf({ extra: transferOf(WALLET, OTHER, 1_000_000_000n) }),
      "wrong_transaction",
      "differs"
    );
  });

  test("a claim of another program, or with other data or accounts, is refused", async () => {
    await refusedAs(
      await preparedClaim({ programAddress: OTHER }),
      "wrong_transaction",
      "differs"
    );
    const own = await ownClaim();
    const flipped = Uint8Array.from(own.data!);
    flipped[0] ^= 1;
    await refusedAs(
      await claimMadeOf({ claim: { ...own, data: flipped } }),
      "wrong_transaction",
      "differs"
    );
    // A position other than the token's own (dlmm_claim_fees' 15th account).
    const positionAt = CLAIM_ACCOUNTS.findIndex(
      ([name]) => name === "position"
    );
    expect(positionAt).toBe(14);
    expect(own.accounts![positionAt].address).toBe(ACCOUNTS.position);
    await refusedAs(
      await claimMadeOf({
        claim: {
          ...own,
          accounts: own.accounts!.map((meta, i) =>
            i === positionAt ? { ...meta, address: OTHER } : meta
          ),
        },
      }),
      "wrong_transaction",
      "differs"
    );
    // The pool's accounts the browser read, not others: its two tick arrays swapped.
    await refusedAs(
      await preparedClaim({
        accounts: {
          ...ACCOUNTS,
          tickArrayLower: ACCOUNTS.tickArrayUpper,
          tickArrayUpper: ACCOUNTS.tickArrayLower,
        },
      }),
      "wrong_transaction",
      "differs"
    );
  });

  test("a budget other than the claim's is refused", async () => {
    for (const config of [
      {
        computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        priorityFeeLamports: 1n,
      },
      {
        computeUnitLimit: DLMM_CLAIM_FEES_COMPUTE_UNIT_LIMIT + 1,
        loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      },
    ])
      await refusedAs(
        await claimMadeOf({ config }),
        "wrong_transaction",
        "differs"
      );
  });

  test("the member's wallet never pays: a claim it would pay isn't paid by Bench's payer as the chain names it, which is refused", async () => {
    await refusedAs(
      await preparedClaim({ benchPayer: WALLET }),
      "wrong_transaction",
      "isn't paid by Bench's payer"
    );
  });

  test("the fee payer is Bench's payer as the program's settings name it, never whoever Bench's answer names (the second review's H-37)", async () => {
    // Bench's answer paid by someone else: refused, though the claim is
    // otherwise the member's own.
    await refusedAs(
      await preparedClaim({ benchPayer: OTHER }),
      "wrong_transaction",
      "isn't paid by Bench's payer"
    );
    // Where the chain names OTHER, that same claim is the member's.
    expect(
      await checkPreparedClaim(await preparedClaim({ benchPayer: OTHER }), {
        ...ASKED,
        benchPayer: OTHER,
      })
    ).toBe(WALLET);
    // Without the chain's payer nothing can be checked.
    const { benchPayer: _, ...unread } = ASKED;
    void _;
    await expect(
      checkPreparedClaim(await preparedClaim(), unread)
    ).rejects.toMatchObject({ code: "settings_unread", status: 0 });
  });

  test("claimFees reads Bench's payer from the chain where the page passes none, and stops before Bench is asked where it can't", async () => {
    const { benchPayer: _, ...unread } = ASKED;
    void _;
    for (const [chain, code] of [
      [{ benchPayer: async () => null }, "settings_unread"],
      [
        {
          benchPayer: async () => {
            throw new Error("no RPC");
          },
        },
        "settings_unread",
      ],
    ] as const) {
      const { fetch, calls } = fakeFetch([]);
      await expect(
        claimFees(unread, { fetch, chain, ...fakeSigner() })
      ).rejects.toMatchObject({ code, status: 0 });
      expect(calls).toHaveLength(0);
    }
    // Read from the chain: OTHER, so Bench's claim paid by BENCH_PAYER is refused.
    const { fetch, calls } = fakeFetch([
      {
        status: 200,
        body: {
          transaction: await preparedClaim(),
          payout: { owner: "1", bench: "1" },
        },
      },
    ]);
    const signer = fakeSigner();
    await expect(
      claimFees(unread, {
        fetch,
        chain: { benchPayer: async () => OTHER },
        ...signer,
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    expect(calls).toHaveLength(1);
  });

  test("a claim that isn't version 1 is refused", async () => {
    const claim = await ownClaim();
    const legacy = pipe(
      createTransactionMessage({ version: 0 }),
      (m) =>
        setTransactionMessageFeePayerSigner(createNoopSigner(BENCH_PAYER), m),
      (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
      (m) => appendTransactionMessageInstruction(claim, m)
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
});

describe("the claim-fees client", () => {
  test("prepare, one signature, relay: claimed, with what the claim was prepared to pay", async () => {
    const { fetch, calls } = fakeFetch([prepared(), claimed]);
    const signer = fakeSigner();
    const stages: ClaimFeesStage[] = [];
    const result = await claimFees(ASKED, {
      fetch,
      ...signer,
      onStage: (stage) => stages.push(stage),
    });
    expect(result).toEqual({
      status: "claimed",
      signature: "sig1",
      payout: { owner: 6_000_001n, bench: 6_000_000n },
    });
    expect(signer.signed).toEqual([UNSIGNED]);
    expect(stages).toEqual(["preparing", "signing", "confirming"]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/claim-fees/prepare",
      "/api/claim-fees/relay",
    ]);
    // The fees are the member's own token's: prepare names nothing.
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.cache).toBe("no-store");
    expect(calls[0].body).toEqual({});
    expect(calls[1].init.method).toBe("POST");
    expect(calls[1].body).toEqual({ transaction: `${UNSIGNED}+signed` });
  });

  test("a prepared transaction that isn't the member's own claim is never signed or relayed", async () => {
    for (const wire of [
      await preparedClaim({ mint: OTHER }),
      await claimMadeOf({ extra: transferOf(WALLET, OTHER, 1n) }),
    ]) {
      const { fetch, calls } = fakeFetch([prepared(undefined, wire)]);
      const signer = fakeSigner();
      const stages: ClaimFeesStage[] = [];
      await expect(
        claimFees(ASKED, {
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

  test("lamports stay exact beyond what a number holds, and nothing for Bench is still a payout", async () => {
    const { fetch } = fakeFetch([
      prepared({ owner: "18446744073709551615", bench: "0" }),
      claimed,
    ]);
    const { payout } = await claimFees(ASKED, { fetch, ...fakeSigner() });
    expect(payout).toEqual({ owner: 18_446_744_073_709_551_615n, bench: 0n });
  });

  test("Bench's refusals of prepare arrive with their code, and nothing is signed", async () => {
    for (const [status, code] of [
      [409, "nothing_to_claim"],
      [409, "owner_below_rent"],
      [409, "below_minimum"],
      [409, "not_live"],
      [404, "no_token"],
      [503, "payer_low"],
      [429, "rate_limited"],
      [401, "signed_out"],
    ] as const) {
      const { fetch, calls } = fakeFetch([refusal(status, code)]);
      const signer = fakeSigner();
      const error = await claimFees(ASKED, { fetch, ...signer }).catch(
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(ClaimFeesRequestError);
      expect(error).toMatchObject({
        name: "ClaimFeesRequestError",
        code,
        status,
        message: `refused: ${code}`,
      });
      expect(signer.signed).toEqual([]);
      expect(calls).toHaveLength(1);
    }
  });

  test("a refusal of the relay arrives with its code and logs, and nothing is sent twice", async () => {
    const { fetch, calls } = fakeFetch([
      prepared(),
      refusal(422, "simulation_failed", ["Program log: refused"]),
    ]);
    const signer = fakeSigner();
    await expect(claimFees(ASKED, { fetch, ...signer })).rejects.toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
    expect(signer.signed).toEqual([UNSIGNED]);
    expect(calls).toHaveLength(2);

    // What became of a claim that was sent: each has its own code.
    for (const [status, code] of [
      [409, "claim_failed"],
      [504, "not_confirmed"],
      [502, "send_failed"],
      [409, "nothing_to_claim"],
      [403, "not_own_wallet"],
    ] as const) {
      const relayed = fakeFetch([prepared(), refusal(status, code)]);
      await expect(
        claimFees(ASKED, { fetch: relayed.fetch, ...fakeSigner() })
      ).rejects.toMatchObject({ code, status });
      expect(relayed.calls).toHaveLength(2);
    }
  });

  test("a signing failure stops before the relay", async () => {
    const { fetch, calls } = fakeFetch([prepared()]);
    await expect(
      claimFees(ASKED, {
        fetch,
        signTransaction: () => Promise.reject(new Error("no session")),
      })
    ).rejects.toThrow("no session");
    expect(calls).toHaveLength(1);
  });

  test("a prepare answer that can't be read is an error, before anything is signed", async () => {
    for (const body of [
      "not json",
      {},
      { transaction: UNSIGNED },
      { transaction: "", payout: { owner: "1", bench: "1" } },
      { transaction: 7, payout: { owner: "1", bench: "1" } },
      { transaction: UNSIGNED, payout: null },
      { transaction: UNSIGNED, payout: { owner: "1" } },
      { transaction: UNSIGNED, payout: { owner: 6000001, bench: 6000000 } },
      { transaction: UNSIGNED, payout: { owner: "1.5", bench: "1" } },
      { transaction: UNSIGNED, payout: { owner: "-1", bench: "1" } },
      { transaction: UNSIGNED, payout: { owner: "0x10", bench: "1" } },
      { transaction: UNSIGNED, payout: { owner: "", bench: "1" } },
      {
        transaction: UNSIGNED,
        payout: { owner: "1", bench: "1".repeat(21) },
      },
    ]) {
      const { fetch, calls } = fakeFetch([{ status: 200, body }]);
      const signer = fakeSigner();
      await expect(
        claimFees(ASKED, { fetch, ...signer })
      ).rejects.toMatchObject({
        name: "ClaimFeesRequestError",
        code: "request_failed",
        status: 0,
      });
      expect(signer.signed).toEqual([]);
      expect(calls).toHaveLength(1);
    }
  });

  test("a relay answer that can't be read is an error, not a success", async () => {
    for (const body of [
      "not json",
      {},
      { status: "claimed" },
      { status: "claimed", signature: 7 },
      { status: "pending", signature: "sig1" },
      { signature: "sig1" },
    ]) {
      const { fetch } = fakeFetch([prepared(), { status: 200, body }]);
      await expect(
        claimFees(ASKED, { fetch, ...fakeSigner() })
      ).rejects.toMatchObject({ code: "request_failed", status: 0 });
    }
  });

  test("an error without a body still names its status", async () => {
    const first = fakeFetch([{ status: 502, body: "Bad Gateway" }]);
    await expect(
      claimFees(ASKED, { fetch: first.fetch, ...fakeSigner() })
    ).rejects.toMatchObject({
      code: "request_failed",
      status: 502,
      message: "Bench answered 502",
    });
    const second = fakeFetch([
      prepared(),
      { status: 504, body: "Gateway Timeout" },
    ]);
    await expect(
      claimFees(ASKED, { fetch: second.fetch, ...fakeSigner() })
    ).rejects.toMatchObject({
      code: "request_failed",
      status: 504,
      message: "Bench answered 504",
    });
  });

  test("a request that gets no answer is an error of the same kind; after the relay's, the claim may have been sent", async () => {
    const first = fakeFetch(["unreachable"]);
    const signer = fakeSigner();
    const unprepared = await claimFees(ASKED, {
      fetch: first.fetch,
      ...signer,
    }).catch((caught: unknown) => caught);
    expect(unprepared).toBeInstanceOf(ClaimFeesRequestError);
    expect(unprepared).toMatchObject({ code: "request_failed", status: 0 });
    expect((unprepared as Error).message).not.toContain("Failed to fetch");
    expect(signer.signed).toEqual([]);

    const second = fakeFetch([prepared(), "unreachable"]);
    const unanswered = await claimFees(ASKED, {
      fetch: second.fetch,
      ...fakeSigner(),
    }).catch((caught: unknown) => caught);
    expect(unanswered).toBeInstanceOf(ClaimFeesRequestError);
    expect(unanswered).toMatchObject({ code: "request_failed", status: 0 });
    expect((unanswered as Error).message).toContain("may or may not");
    expect(second.calls).toHaveLength(2);
  });

  test("a request that hangs ends the same way, at its own time limit", async () => {
    const unprepared = fakeFetch(["silent"]);
    const signer = fakeSigner();
    await expect(
      claimFees(ASKED, {
        fetch: unprepared.fetch,
        ...signer,
        timeouts: { prepareMs: 10 },
      })
    ).rejects.toMatchObject({
      code: "request_failed",
      status: 0,
      message: "Bench didn't answer",
    });
    expect(signer.signed).toEqual([]);

    const unrelayed = fakeFetch([prepared(), "silent"]);
    const error = await claimFees(ASKED, {
      fetch: unrelayed.fetch,
      ...fakeSigner(),
      timeouts: { relayMs: 10 },
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "request_failed", status: 0 });
    expect((error as Error).message).toContain("may or may not");
    expect(unrelayed.calls.every((call) => call.init.signal)).toBe(true);
  });

  test("without a signer of its own it refuses a transaction it can't read, before any signing session", async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 200,
        body: {
          transaction: "not a transaction",
          payout: { owner: "1", bench: "1" },
        },
      },
    ]);
    await expect(claimFees(ASKED, { fetch })).rejects.toMatchObject({
      name: "ClaimFeesRequestError",
      code: "bad_transaction",
      status: 0,
    });
    expect(calls).toHaveLength(1);
  });
});
