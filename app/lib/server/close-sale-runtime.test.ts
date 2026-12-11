import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getBase58Decoder,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import {
  allowCloseSalePrepare,
  allowCloseSaleRelay,
  CLOSE_REFUSALS_A_DAY,
  closeSaleRefusals,
  createCloseSaleRpc,
  launchLine,
} from "./close-sale-runtime";
import { RelayTimeoutError } from "./relay-rpc";

/**
 * The close's RPC calls (close-sale-runtime.ts: createCloseSaleRpc) are the
 * relays' own, each within its time limit (relay-rpc.ts): a node that hangs
 * can't hold an owner's close for minutes.
 */

const WIRE = "AQID" as Base64EncodedWireTransaction;
const SIGNATURE = getBase58Decoder().decode(
  new Uint8Array(64).fill(7)
) as Signature;
const BLOCKHASH = getBase58Decoder().decode(new Uint8Array(32).fill(9));

type Call = { method: string; params: unknown; signal?: AbortSignal | null };
let calls: Call[];
let fetchSpy: ReturnType<typeof spyOn> | undefined;

/** A node behind `fetch`: it answers with `result(method)`, or hangs until the request is aborted. */
function node(result: ((method: string) => unknown) | "hangs") {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    if (String(input) !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    const body = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown;
    };
    calls.push({
      method: body.method,
      params: body.params,
      signal: init?.signal,
    });
    if (result === "hangs")
      return new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError"))
        )
      );
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: result(body.method),
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch);
}

beforeEach(() => {
  calls = [];
});
afterEach(() => {
  fetchSpy?.mockRestore();
});

describe("the close's RPC calls", () => {
  test("a status look held to a slot: an answer from a node behind it is no answer (the second review's H-17)", async () => {
    node(() => ({
      context: { slot: 99 },
      value: [null],
    }));
    const rpc = createCloseSaleRpc(SECRET_RPC_URL);
    // Behind the floor: it throws, whatever it said.
    expect(
      await rpc.signatureStatus(SIGNATURE, { minContextSlot: 100n }).then(
        () => "answered",
        (error: unknown) => (error as Error).name
      )
    ).toBe("RelayBehindError");
    // At or past it: its answer counts.
    expect(
      await rpc.signatureStatus(SIGNATURE, { minContextSlot: 99n })
    ).toBeNull();
  });

  test("each goes out with a time limit of its own; the simulation checks no signature", async () => {
    node((method) =>
      method === "getLatestBlockhash"
        ? {
            context: { slot: 1 },
            value: { blockhash: BLOCKHASH, lastValidBlockHeight: 150 },
          }
        : method === "simulateTransaction"
          ? {
              context: { slot: 1 },
              value: { err: null, logs: [], accounts: null, returnData: null },
            }
          : method === "getEpochInfo"
            ? {
                absoluteSlot: 1_000,
                blockHeight: 900,
                epoch: 1,
                slotIndex: 0,
                slotsInEpoch: 432_000,
                transactionCount: null,
              }
            : method === "sendTransaction"
              ? SIGNATURE
              : {
                  context: { slot: 1 },
                  value: [
                    {
                      slot: 1,
                      confirmations: null,
                      err: null,
                      confirmationStatus: "confirmed",
                    },
                  ],
                }
    );
    const rpc = createCloseSaleRpc(SECRET_RPC_URL);
    expect(await rpc.latestBlockhash()).toEqual({
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 150n,
    });
    expect(await rpc.simulate(WIRE)).toEqual({ err: null, logs: [] });
    expect(await rpc.chainHeight()).toEqual({
      blockHeight: 900n,
      slot: 1_000n,
    });
    await rpc.send(WIRE);
    expect(await rpc.signatureStatus(SIGNATURE)).toEqual({
      confirmed: true,
      err: null,
    });
    expect(calls.map((call) => call.method)).toEqual([
      "getLatestBlockhash",
      "simulateTransaction",
      "getEpochInfo",
      "sendTransaction",
      "getSignatureStatuses",
    ]);
    expect(calls[1].params).toMatchObject([WIRE, { sigVerify: false }]);
    // The chain's height at "confirmed": the close has run out once it is
    // past the blockhash's last valid height (the second review's H-17).
    expect(calls[2].params).toEqual([{ commitment: "confirmed" }]);
    // The sender asks about a close it sent a moment ago: the recent statuses.
    expect(calls[4].params).toEqual([
      [SIGNATURE],
      { searchTransactionHistory: false },
    ]);
    for (const call of calls) expect(call.signal).toBeInstanceOf(AbortSignal);
  });

  test("a send asks the node for no retries of its own and skips the preflight: the sender sends the same bytes again itself", async () => {
    node(() => SIGNATURE);
    await createCloseSaleRpc(SECRET_RPC_URL).send(WIRE);
    expect(calls.map((call) => call.method)).toEqual(["sendTransaction"]);
    expect(calls[0].params).toMatchObject([
      WIRE,
      { encoding: "base64", skipPreflight: true, maxRetries: 0 },
    ]);
  });

  test("prepare's simulation runs on the node's own latest blockhash, where asked; the relay's on the close's own", async () => {
    node(() => ({
      context: { slot: 1 },
      value: { err: null, logs: [], accounts: null, returnData: null },
    }));
    const rpc = createCloseSaleRpc(SECRET_RPC_URL);
    await rpc.simulate(WIRE, { replaceRecentBlockhash: true });
    await rpc.simulate(WIRE);
    const optionsOf = (call: Call) =>
      (call.params as [unknown, Record<string, unknown>])[1];
    expect(optionsOf(calls[0])).toMatchObject({
      sigVerify: false,
      replaceRecentBlockhash: true,
    });
    expect(optionsOf(calls[1])).toMatchObject({ sigVerify: false });
    expect(optionsOf(calls[1])).not.toHaveProperty("replaceRecentBlockhash");
  });

  test("a node that hangs is given up at each request's time, and what is said names no URL", async () => {
    node("hangs");
    const rpc = createCloseSaleRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: 40,
      simulateTimeoutMs: 40,
      sendTimeoutMs: 40,
      statusTimeoutMs: 40,
    });
    for (const request of [
      () => rpc.latestBlockhash(),
      () => rpc.simulate(WIRE),
      () => rpc.chainHeight(),
      () => rpc.send(WIRE),
      () => rpc.signatureStatus(SIGNATURE),
    ]) {
      const started = Date.now();
      const error = await request().then(
        () => null,
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(RelayTimeoutError);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect((error as Error).message).not.toContain("api-key");
    }
    expect(calls).toHaveLength(5);
    for (const call of calls) expect(call.signal?.aborted).toBe(true);
  });
});

describe("the close's limits per member, which bound what closes can cost Bench", () => {
  // Bench pays each close that lands, since 2026-11-30 its priority fee
  // too, and closes are outside the payer's daily budget: these two numbers
  // are the bound (docs/creator-withdrawal-model.md, Launch reliability).
  test("ten prepared closes in ten minutes", () => {
    const member = "44444444-4444-4444-8444-444444444444";
    for (let i = 0; i < 10; i++)
      expect(allowCloseSalePrepare(member)).toBe(true);
    expect(allowCloseSalePrepare(member)).toBe(false);
    expect(allowCloseSalePrepare("55555555-5555-4555-8555-555555555555")).toBe(
      true
    );
  });

  test("sixty relayed closes in ten minutes: a press's five minutes of asking again, and no more", () => {
    const member = "66666666-6666-4666-8666-666666666666";
    for (let i = 0; i < 60; i++) expect(allowCloseSaleRelay(member)).toBe(true);
    expect(allowCloseSaleRelay(member)).toBe(false);
    expect(allowCloseSaleRelay("77777777-7777-4777-8777-777777777777")).toBe(
      true
    );
  });

  // Decided 2026-11-30: the sixty alone left about 0.95 SOL a day to an
  // owner who makes closes land refused on purpose (8,640 closes at 110,000
  // lamports); three a day is 0.00033 SOL.
  test("three closes that landed refused within a day pause the member's closes, for a day from the first", () => {
    const DAY = 24 * 60 * 60_000;
    const member = "88888888-8888-4888-8888-888888888888";
    // A number of its own: a change of the constant has to change this too.
    expect(CLOSE_REFUSALS_A_DAY).toBe(3);
    closeSaleRefusals.note(member, "first");
    closeSaleRefusals.note(member, "second");
    expect(closeSaleRefusals.pausedFor(member)).toBe(0);
    closeSaleRefusals.note(member, "third");
    const left = closeSaleRefusals.pausedFor(member);
    expect(left).toBeGreaterThan(DAY - 60_000);
    expect(left).toBeLessThanOrEqual(DAY);
    expect(
      closeSaleRefusals.pausedFor("99999999-9999-4999-8999-999999999999")
    ).toBe(0);
  });
});

describe("the verification round: the close's RPC and the follow-up's lines", () => {
  test("N-20 (C): whether the close's blockhash can still land, from a node at the slot asked for; one behind it is no answer", async () => {
    node(() => ({ context: { slot: 700 }, value: true }));
    const rpc = createCloseSaleRpc(SECRET_RPC_URL);
    expect(
      await rpc.blockhashValid!(BLOCKHASH as never, { minContextSlot: 700n })
    ).toBe(true);
    await expect(
      rpc.blockhashValid!(BLOCKHASH as never, { minContextSlot: 701n })
    ).rejects.toThrow("The node hasn't reached the slot the look was held to");
    expect(calls.map((call) => call.method)).toEqual([
      "isBlockhashValid",
      "isBlockhashValid",
    ]);
  });

  test("each launch failure has its line: orders out of the book and an untrusted store as alerts, by why; a sale over the follow-up's cap left to the settle job; counts only", () => {
    const held = { unlanded: 0, missing: 0, spoiled: 0, unlisted: 0 };
    const lines = [
      launchLine({
        status: "failed",
        kind: "levels-missing",
        revealHeld: true,
        held: { ...held, missing: 2 },
      }),
      launchLine({
        status: "failed",
        kind: "levels-spoiled",
        revealHeld: true,
        held: { ...held, spoiled: 1 },
      }),
      launchLine({
        status: "failed",
        kind: "listing-mismatch",
        revealHeld: true,
        held: { ...held, unlisted: 1 },
      }),
      launchLine({
        status: "failed",
        kind: "simulation-failed",
        revealHeld: true,
        held: { ...held, unlanded: 1 },
      }),
      launchLine({ status: "failed", kind: "levels-unreadable" }),
      launchLine({ status: "failed", kind: "over-cap" }),
      launchLine({ status: "failed", kind: "cap-reached" }),
      launchLine({ status: "failed", kind: "switched-off" }),
      launchLine({ status: "failed", kind: "payer-short" }),
      launchLine({
        status: "failed",
        kind: "read-back-failed",
        checks: ["pool-creator"],
      }),
      launchLine({
        status: "failed",
        kind: "simulation-failed",
        error: "BlockhashNotFound",
      }),
      launchLine({
        status: "failed",
        kind: "simulation-failed",
        error: "InstructionError 2 Custom 6012",
      }),
      launchLine({ status: "failed", kind: "simulation-failed" }),
    ];
    expect(lines).toEqual([
      "[close-sale] [alert] sealed orders whose level Bench doesn't hold: 2; the launch waits for them",
      "[close-sale] [alert] stored levels that don't open to their order: 1; the launch waits for them",
      "[close-sale] [alert] the tickets listed and the orders in the book don't add up to the sale's depositors: the launch waits",
      "[close-sale] [alert] a reveal didn't land (simulation-failed): the launch waits for it",
      "[close-sale] [alert] the stored trust levels can't be trusted: the launch waits",
      "[close-sale] launch passed to the settle job: it needs more than a follow-up may spend",
      "[close-sale] the follow-up's spending cap is reached: the settle job goes on",
      "[close-sale] Meteora's switch holds the launch: the settle job launches it once Meteora switches it on again",
      "[close-sale] launch failed: payer-short",
      "[close-sale] launch read-back failed: pool-creator",
      "[close-sale] launch failed: simulation-failed (BlockhashNotFound)",
      "[close-sale] launch failed: simulation-failed (InstructionError 2 Custom 6012)",
      "[close-sale] launch failed: simulation-failed",
    ]);
  });
});
