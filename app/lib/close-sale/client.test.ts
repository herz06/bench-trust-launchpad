import { describe, expect, test } from "bun:test";
import {
  closeTrustedSale,
  CloseSaleRequestError,
  resumeCloseSale,
  type FetchLike,
} from "./client";

type Call = { path: string; init: RequestInit; body: unknown };

/** A fetch answering each call in turn, recording it. */
function fakeFetch(answers: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(String(init.body)) });
    const answer = answers[calls.length - 1];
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

describe("the close-sale client", () => {
  test("prepare, one signature, relay: closed and launched", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
      {
        status: 200,
        body: { status: "closed", signature: "sig1", launch: "launched" },
      },
    ]);
    const signer = fakeSigner();
    const result = await closeTrustedSale({ fetch, ...signer });
    expect(result).toEqual({
      status: "closed",
      signature: "sig1",
      launch: "launched",
    });
    expect(signer.signed).toEqual(["unsigned"]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/close-sale/prepare",
      "/api/close-sale/relay",
    ]);
    // The sale is the member's own: prepare names nothing.
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].body).toEqual({});
    expect(calls[1].body).toEqual({ transaction: "unsigned+signed" });
  });

  test("a launch that is still on its way or failed for now is passed on; the close stands", async () => {
    for (const launch of ["pending", "failed"] as const) {
      const { fetch } = fakeFetch([
        { status: 200, body: { transaction: "unsigned" } },
        // No signature: the sale was closed already.
        { status: 200, body: { status: "closed", launch } },
      ]);
      expect(await closeTrustedSale({ fetch, ...fakeSigner() })).toEqual({
        status: "closed",
        launch,
      });
    }
  });

  test("a close that is still on its way comes back with the signed transaction, to ask again", async () => {
    const { fetch } = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
      { status: 202, body: { status: "pending", signature: "sig1" } },
    ]);
    const result = await closeTrustedSale({ fetch, ...fakeSigner() });
    expect(result).toEqual({
      status: "pending",
      signature: "sig1",
      transaction: "unsigned+signed",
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

  test("a nonce another close took, or one that moved on, is prepared and signed again", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "first" } },
      refusal(409, "nonce_taken"),
      { status: 200, body: { transaction: "second" } },
      refusal(409, "stale_nonce"),
      { status: 200, body: { transaction: "third" } },
      {
        status: 200,
        body: { status: "closed", signature: "sig3", launch: "launched" },
      },
    ]);
    const signer = fakeSigner();
    const result = await closeTrustedSale({ fetch, ...signer });
    expect(result).toEqual({
      status: "closed",
      signature: "sig3",
      launch: "launched",
    });
    expect(signer.signed).toEqual(["first", "second", "third"]);
    expect(calls).toHaveLength(6);
    expect(calls[5].body).toEqual({ transaction: "third+signed" });
  });

  test("it gives up after three attempts", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "first" } },
      refusal(409, "nonce_taken"),
      { status: 200, body: { transaction: "second" } },
      refusal(409, "nonce_taken"),
      { status: 200, body: { transaction: "third" } },
      refusal(409, "nonce_taken"),
    ]);
    await expect(
      closeTrustedSale({ fetch, ...fakeSigner() })
    ).rejects.toMatchObject({ code: "nonce_taken", status: 409 });
    expect(calls).toHaveLength(6);
  });

  test("Bench's refusals arrive with their code, and nothing is signed after a refused prepare", async () => {
    const { fetch, calls } = fakeFetch([refusal(409, "empty_sale")]);
    const signer = fakeSigner();
    const error = await closeTrustedSale({ fetch, ...signer }).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(CloseSaleRequestError);
    expect(error).toMatchObject({
      code: "empty_sale",
      status: 409,
      message: "refused: empty_sale",
    });
    expect(signer.signed).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("any other refusal of the relay isn't retried, and its logs come along", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
      refusal(422, "simulation_failed", ["Program log: refused"]),
    ]);
    await expect(
      closeTrustedSale({ fetch, ...fakeSigner() })
    ).rejects.toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
    expect(calls).toHaveLength(2);

    // A close of theirs that is on its way already isn't started twice.
    const pending = fakeFetch([refusal(409, "close_pending")]);
    await expect(
      closeTrustedSale({ fetch: pending.fetch, ...fakeSigner() })
    ).rejects.toMatchObject({ code: "close_pending" });
    expect(pending.calls).toHaveLength(1);
  });

  test("a signing failure stops before the relay", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "unsigned" } },
    ]);
    await expect(
      closeTrustedSale({
        fetch,
        signTransaction: () => Promise.reject(new Error("no session")),
      })
    ).rejects.toThrow("no session");
    expect(calls).toHaveLength(1);
  });

  test("an answer that can't be read is an error, not a success", async () => {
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
      });
    }
    // An error without a body still names its status.
    const { fetch } = fakeFetch([{ status: 502, body: "Bad Gateway" }]);
    await expect(resumeCloseSale("signed", { fetch })).rejects.toMatchObject({
      code: "request_failed",
      status: 502,
      message: "Bench answered 502",
    });
  });

  test("without a signer of its own it refuses a transaction it can't read, before any signing session", async () => {
    const { fetch, calls } = fakeFetch([
      { status: 200, body: { transaction: "not a transaction" } },
    ]);
    await expect(closeTrustedSale({ fetch })).rejects.toMatchObject({
      code: "bad_transaction",
    });
    expect(calls).toHaveLength(1);
  });
});
