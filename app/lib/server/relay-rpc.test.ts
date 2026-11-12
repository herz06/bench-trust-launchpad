import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getBase58Decoder,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import {
  createRelayRpc,
  RELAY_CONFIRM_TIMEOUT_MS,
  RELAY_POLL_INTERVAL_MS,
  RELAY_SEND_TIMEOUT_MS,
  RELAY_SIMULATE_TIMEOUT_MS,
  RELAY_STATUS_TIMEOUT_MS,
  RelayTimeoutError,
} from "./relay-rpc";

/** A transaction as the relays hand it on: its content is the node's business. */
const WIRE = "AQID" as Base64EncodedWireTransaction;
const SIGNATURE = getBase58Decoder().decode(
  new Uint8Array(64).fill(7)
) as Signature;

type Call = { method: string; signal: AbortSignal | null | undefined };

/** What a fake node does with one request: answer it, or never. */
type Behaviour =
  | { result: unknown }
  | { error: "down" }
  /** Never answers, and gives up when the request is aborted, as `fetch` does. */
  | "hangs"
  /** Never answers, whatever happens to the request. */
  | "ignores";

let calls: Call[];
let fetchSpy: ReturnType<typeof spyOn>;

/** A node behind `fetch` that does `behave(method, n)` with the nth request of each method. */
function node(behave: (method: string, n: number) => Behaviour) {
  const counts = new Map<string, number>();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit
  ) => {
    if (String(input) !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    const body = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
    };
    calls.push({ method: body.method, signal: init?.signal });
    const n = counts.get(body.method) ?? 0;
    counts.set(body.method, n + 1);
    const behaviour = behave(body.method, n);
    if (behaviour === "ignores") return new Promise(() => {});
    if (behaviour === "hangs")
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError"))
        );
      });
    if ("error" in behaviour)
      throw new TypeError(`fetch failed: ${SECRET_RPC_URL}`);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: body.id, result: behaviour.result }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch);
}

/** A node's answer to a status poll: the transaction as `status` has it, or unknown. */
const statusOf = (
  status: { confirmationStatus: string; err: unknown } | null
): Behaviour => ({
  result: {
    context: { slot: 100 },
    value: [status && { slot: 99, confirmations: null, ...status }],
  },
});

const simulated = (err: unknown): Behaviour => ({
  result: {
    context: { slot: 100 },
    value: {
      err,
      logs: ["Program log: Instruction: PresaleDeposit"],
      accounts: null,
      unitsConsumed: 20_529,
      returnData: null,
    },
  },
});

/** How long `work` took to settle, and how: its value, or what it threw. */
async function timed(
  work: Promise<unknown>
): Promise<{ value?: unknown; error?: unknown; ms: number }> {
  const started = Date.now();
  const outcome = await work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  return { ...outcome, ms: Date.now() - started };
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  fetchSpy?.mockRestore();
});

describe("the limits", () => {
  test("15 seconds for a simulation and for a send, 10 for each status poll, 45 for the confirmation, a poll every half second", () => {
    expect(RELAY_SIMULATE_TIMEOUT_MS).toBe(15_000);
    expect(RELAY_SEND_TIMEOUT_MS).toBe(15_000);
    expect(RELAY_STATUS_TIMEOUT_MS).toBe(10_000);
    expect(RELAY_CONFIRM_TIMEOUT_MS).toBe(45_000);
    expect(RELAY_POLL_INTERVAL_MS).toBe(500);
  });
});

describe("a node that answers", () => {
  test("a simulation: what the node said of it, its error and its logs", async () => {
    node(() => simulated({ InstructionError: [1, { Custom: 6036 }] }));
    const rpc = createRelayRpc(SECRET_RPC_URL);
    // As the RPC library hands it on: numbers as bigints.
    expect(await rpc.simulate(WIRE)).toEqual({
      err: { InstructionError: [1n, { Custom: 6036n }] },
      logs: ["Program log: Instruction: PresaleDeposit"],
    });
    expect(calls.map((call) => call.method)).toEqual(["simulateTransaction"]);
  });

  test("a send, and a confirmation once the node says confirmed or finalized, with the transaction's error", async () => {
    let polls = 0;
    node((method) => {
      if (method === "sendTransaction") return { result: SIGNATURE };
      polls += 1;
      // Not seen, then processed, then confirmed.
      return polls === 1
        ? statusOf(null)
        : polls === 2
          ? statusOf({ confirmationStatus: "processed", err: null })
          : statusOf({ confirmationStatus: "confirmed", err: null });
    });
    const rpc = createRelayRpc(SECRET_RPC_URL, { pollIntervalMs: 1 });
    await rpc.send(WIRE);
    expect(await rpc.confirm(SIGNATURE)).toEqual({ err: null });
    expect(polls).toBe(3);
    // Finalized, with the program's refusal.
    fetchSpy.mockRestore();
    node(() =>
      statusOf({
        confirmationStatus: "finalized",
        err: { InstructionError: [1, { Custom: 6010 }] },
      })
    );
    expect(await createRelayRpc(SECRET_RPC_URL).confirm(SIGNATURE)).toEqual({
      err: { InstructionError: [1n, { Custom: 6010n }] },
    });
  });

  test("every request goes out with a signal of its own, which its time aborts", async () => {
    node((method) =>
      method === "simulateTransaction"
        ? simulated(null)
        : method === "sendTransaction"
          ? { result: SIGNATURE }
          : statusOf({ confirmationStatus: "confirmed", err: null })
    );
    const rpc = createRelayRpc(SECRET_RPC_URL);
    await rpc.simulate(WIRE);
    await rpc.send(WIRE);
    await rpc.confirm(SIGNATURE);
    expect(calls.map((call) => call.method)).toEqual([
      "simulateTransaction",
      "sendTransaction",
      "getSignatureStatuses",
    ]);
    for (const call of calls) {
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.signal?.aborted).toBe(false);
    }
    expect(new Set(calls.map((call) => call.signal)).size).toBe(3);
  });
});

describe("a node that hangs", () => {
  for (const behaviour of ["hangs", "ignores"] as const)
    test(`the simulation and the send are given up at their time (a transport that ${behaviour === "hangs" ? "heeds" : "ignores"} the abort)`, async () => {
      node(() => behaviour);
      const rpc = createRelayRpc(SECRET_RPC_URL, {
        simulateTimeoutMs: 40,
        sendTimeoutMs: 60,
      });
      const simulation = await timed(rpc.simulate(WIRE));
      expect(simulation.error).toBeInstanceOf(RelayTimeoutError);
      expect(simulation.ms).toBeGreaterThanOrEqual(30);
      expect(simulation.ms).toBeLessThan(1_000);
      const send = await timed(rpc.send(WIRE));
      expect(send.error).toBeInstanceOf(RelayTimeoutError);
      expect(send.ms).toBeGreaterThanOrEqual(50);
      expect(send.ms).toBeLessThan(1_000);
      // The request was aborted, and what is said names no URL.
      for (const call of calls) expect(call.signal?.aborted).toBe(true);
      for (const { error } of [simulation, send]) {
        expect(String((error as Error).message)).not.toContain("api-key");
        expect(String((error as Error).message)).not.toContain(
          "rpc.example.com"
        );
      }
    });

  test("a status poll that gets no answer in time counts as not confirmed yet: the polls go on, and a later one confirms", async () => {
    let polls = 0;
    node(() => {
      polls += 1;
      return polls <= 2
        ? "hangs"
        : statusOf({ confirmationStatus: "confirmed", err: null });
    });
    const rpc = createRelayRpc(SECRET_RPC_URL, {
      statusTimeoutMs: 30,
      pollIntervalMs: 1,
      confirmTimeoutMs: 5_000,
    });
    const confirmation = await timed(rpc.confirm(SIGNATURE));
    expect(confirmation).toMatchObject({ value: { err: null } });
    expect(polls).toBe(3);
    expect(confirmation.ms).toBeLessThan(2_000);
    // The two that hung were aborted.
    expect(calls.slice(0, 2).map((call) => call.signal?.aborted)).toEqual([
      true,
      true,
    ]);
  });

  for (const behaviour of ["hangs", "ignores"] as const)
    test(`polls that never get an answer: the confirmation fails at its own deadline, polling until then (a transport that ${behaviour === "hangs" ? "heeds" : "ignores"} the abort)`, async () => {
      node(() => behaviour);
      const rpc = createRelayRpc(SECRET_RPC_URL, {
        statusTimeoutMs: 40,
        pollIntervalMs: 1,
        confirmTimeoutMs: 300,
      });
      const confirmation = await timed(rpc.confirm(SIGNATURE));
      expect(confirmation.error).toBeInstanceOf(Error);
      expect(confirmation.error).not.toBeInstanceOf(RelayTimeoutError);
      expect((confirmation.error as Error).message).toBe(
        "The transaction wasn't confirmed in time"
      );
      expect(confirmation.ms).toBeGreaterThanOrEqual(280);
      expect(confirmation.ms).toBeLessThan(1_500);
      // Several polls, one after the other, each given up.
      expect(calls.length).toBeGreaterThanOrEqual(4);
    });

  test("no poll outlasts the confirmation's own time: a poll of 10 seconds within 100 milliseconds' confirmation ends with it", async () => {
    node(() => "hangs");
    const rpc = createRelayRpc(SECRET_RPC_URL, {
      confirmTimeoutMs: 100,
      pollIntervalMs: 1,
    });
    const confirmation = await timed(rpc.confirm(SIGNATURE));
    expect((confirmation.error as Error).message).toBe(
      "The transaction wasn't confirmed in time"
    );
    expect(confirmation.ms).toBeLessThan(1_000);
  });

  test("a poll that fails for another reason than its time ends the confirmation", async () => {
    node(() => ({ error: "down" }));
    const rpc = createRelayRpc(SECRET_RPC_URL, { pollIntervalMs: 1 });
    const confirmation = await timed(rpc.confirm(SIGNATURE));
    expect(confirmation.error).toBeInstanceOf(Error);
    expect(confirmation.error).not.toBeInstanceOf(RelayTimeoutError);
    expect(calls).toHaveLength(1);
  });

  test("a time that is up says so, and nothing else", () => {
    const error = new RelayTimeoutError();
    expect(error.name).toBe("RelayTimeoutError");
    expect(error.message).toBe("The node didn't answer in time");
  });
});
