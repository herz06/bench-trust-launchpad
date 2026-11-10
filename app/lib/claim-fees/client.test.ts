import { describe, expect, test } from "bun:test";
import { claimFees, ClaimFeesRequestError, type FetchLike } from "./client";

type Call = { path: string; init: RequestInit; body: unknown };

/** A fetch answering each call in turn, recording it. An answer of "unreachable" rejects. */
function fakeFetch(
  answers: Array<{ status: number; body: unknown } | "unreachable">
) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(String(init.body)) });
    const answer = answers[calls.length - 1];
    if (answer === "unreachable") throw new TypeError("Failed to fetch");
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

const prepared = (
  payout: unknown = { owner: "6000001", bench: "6000000" }
) => ({
  status: 200,
  body: { transaction: "unsigned", payout },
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

describe("the claim-fees client", () => {
  test("prepare, one signature, relay: claimed, with what the claim was prepared to pay", async () => {
    const { fetch, calls } = fakeFetch([prepared(), claimed]);
    const signer = fakeSigner();
    const result = await claimFees({ fetch, ...signer });
    expect(result).toEqual({
      status: "claimed",
      signature: "sig1",
      payout: { owner: 6_000_001n, bench: 6_000_000n },
    });
    expect(signer.signed).toEqual(["unsigned"]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/claim-fees/prepare",
      "/api/claim-fees/relay",
    ]);
    // The fees are the member's own token's: prepare names nothing.
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].init.cache).toBe("no-store");
    expect(calls[0].body).toEqual({});
    expect(calls[1].init.method).toBe("POST");
    expect(calls[1].body).toEqual({ transaction: "unsigned+signed" });
  });

  test("lamports stay exact beyond what a number holds, and nothing for Bench is still a payout", async () => {
    const { fetch } = fakeFetch([
      prepared({ owner: "18446744073709551615", bench: "0" }),
      claimed,
    ]);
    const { payout } = await claimFees({ fetch, ...fakeSigner() });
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
      const error = await claimFees({ fetch, ...signer }).catch(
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
    await expect(claimFees({ fetch, ...signer })).rejects.toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
    expect(signer.signed).toEqual(["unsigned"]);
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
        claimFees({ fetch: relayed.fetch, ...fakeSigner() })
      ).rejects.toMatchObject({ code, status });
      expect(relayed.calls).toHaveLength(2);
    }
  });

  test("a signing failure stops before the relay", async () => {
    const { fetch, calls } = fakeFetch([prepared()]);
    await expect(
      claimFees({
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
      { transaction: "unsigned" },
      { transaction: "", payout: { owner: "1", bench: "1" } },
      { transaction: 7, payout: { owner: "1", bench: "1" } },
      { transaction: "unsigned", payout: null },
      { transaction: "unsigned", payout: { owner: "1" } },
      { transaction: "unsigned", payout: { owner: 6000001, bench: 6000000 } },
      { transaction: "unsigned", payout: { owner: "1.5", bench: "1" } },
      { transaction: "unsigned", payout: { owner: "-1", bench: "1" } },
      { transaction: "unsigned", payout: { owner: "0x10", bench: "1" } },
      { transaction: "unsigned", payout: { owner: "", bench: "1" } },
      {
        transaction: "unsigned",
        payout: { owner: "1", bench: "1".repeat(21) },
      },
    ]) {
      const { fetch, calls } = fakeFetch([{ status: 200, body }]);
      const signer = fakeSigner();
      await expect(claimFees({ fetch, ...signer })).rejects.toMatchObject({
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
      await expect(claimFees({ fetch, ...fakeSigner() })).rejects.toMatchObject(
        { code: "request_failed", status: 0 }
      );
    }
  });

  test("an error without a body still names its status", async () => {
    const first = fakeFetch([{ status: 502, body: "Bad Gateway" }]);
    await expect(
      claimFees({ fetch: first.fetch, ...fakeSigner() })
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
      claimFees({ fetch: second.fetch, ...fakeSigner() })
    ).rejects.toMatchObject({
      code: "request_failed",
      status: 504,
      message: "Bench answered 504",
    });
  });

  test("a request that gets no answer is an error of the same kind; after the relay's, the claim may have been sent", async () => {
    const first = fakeFetch(["unreachable"]);
    const signer = fakeSigner();
    const unprepared = await claimFees({ fetch: first.fetch, ...signer }).catch(
      (caught: unknown) => caught
    );
    expect(unprepared).toBeInstanceOf(ClaimFeesRequestError);
    expect(unprepared).toMatchObject({ code: "request_failed", status: 0 });
    expect((unprepared as Error).message).not.toContain("Failed to fetch");
    expect(signer.signed).toEqual([]);

    const second = fakeFetch([prepared(), "unreachable"]);
    const unanswered = await claimFees({
      fetch: second.fetch,
      ...fakeSigner(),
    }).catch((caught: unknown) => caught);
    expect(unanswered).toBeInstanceOf(ClaimFeesRequestError);
    expect(unanswered).toMatchObject({ code: "request_failed", status: 0 });
    expect((unanswered as Error).message).toContain("may or may not");
    expect(second.calls).toHaveLength(2);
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
    await expect(claimFees({ fetch })).rejects.toMatchObject({
      name: "ClaimFeesRequestError",
      code: "bad_transaction",
      status: 0,
    });
    expect(calls).toHaveLength(1);
  });
});
