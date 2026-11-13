import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getBase58Decoder,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import { createCloseSaleRpc } from "./close-sale-runtime";
import { RelayTimeoutError } from "./relay-rpc";

/**
 * The close's RPC calls (close-sale-runtime.ts: createCloseSaleRpc) are the
 * relays' own, each within its time limit (relay-rpc.ts): a node that hangs
 * can't hold an owner's close, or the settle job, for minutes.
 */

const WIRE = "AQID" as Base64EncodedWireTransaction;
const SIGNATURE = getBase58Decoder().decode(
  new Uint8Array(64).fill(7)
) as Signature;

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
  test("each goes out with a time limit of its own; the simulation checks no signature, and a status may search the history", async () => {
    node((method) =>
      method === "simulateTransaction"
        ? {
            context: { slot: 1 },
            value: { err: null, logs: [], accounts: null, returnData: null },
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
    expect(await rpc.simulate(WIRE)).toEqual({ err: null, logs: [] });
    await rpc.send(WIRE);
    expect(await rpc.signatureStatus(SIGNATURE, true)).toEqual({
      confirmed: true,
      err: null,
    });
    expect(calls.map((call) => call.method)).toEqual([
      "simulateTransaction",
      "sendTransaction",
      "getSignatureStatuses",
    ]);
    expect(calls[0].params).toMatchObject([WIRE, { sigVerify: false }]);
    expect(calls[2].params).toEqual([
      [SIGNATURE],
      { searchTransactionHistory: true },
    ]);
    for (const call of calls) expect(call.signal).toBeInstanceOf(AbortSignal);
  });

  test("a node that hangs is given up at each request's time, and what is said names no URL", async () => {
    node("hangs");
    const rpc = createCloseSaleRpc(SECRET_RPC_URL, {
      simulateTimeoutMs: 40,
      sendTimeoutMs: 40,
      statusTimeoutMs: 40,
    });
    for (const request of [
      () => rpc.simulate(WIRE),
      () => rpc.send(WIRE),
      () => rpc.signatureStatus(SIGNATURE, false),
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
    for (const call of calls) expect(call.signal?.aborted).toBe(true);
  });
});
