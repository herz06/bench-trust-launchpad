import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getBase58Decoder,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Signature,
} from "@solana/kit";
import {
  createRelayRpc,
  createSlotReader,
  RELAY_BLOCKHASH_TIMEOUT_MS,
  RELAY_CONFIRM_TIMEOUT_MS,
  RELAY_POLL_INTERVAL_MS,
  RELAY_SEND_TIMEOUT_MS,
  RELAY_SIMULATE_TIMEOUT_MS,
  RELAY_STATUS_TIMEOUT_MS,
  RelayBehindError,
  RelayTimeoutError,
} from "./relay-rpc";

/** A transaction as the relays hand it on: its content is the node's business. */
const WIRE = "AQID" as Base64EncodedWireTransaction;
const SIGNATURE = getBase58Decoder().decode(
  new Uint8Array(64).fill(7)
) as Signature;

type Call = {
  method: string;
  params: unknown;
  signal: AbortSignal | null | undefined;
};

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
      params: unknown;
    };
    calls.push({
      method: body.method,
      params: body.params,
      signal: init?.signal,
    });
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
  test("15 seconds for a simulation and for a send, 10 for each status poll and for a blockhash, 45 for the confirmation, a poll every half second", () => {
    expect(RELAY_SIMULATE_TIMEOUT_MS).toBe(15_000);
    expect(RELAY_SEND_TIMEOUT_MS).toBe(15_000);
    expect(RELAY_STATUS_TIMEOUT_MS).toBe(10_000);
    expect(RELAY_BLOCKHASH_TIMEOUT_MS).toBe(10_000);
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

  test("a simulation checks no signature: every relay simulates what the member signed, before Bench's payer signs", async () => {
    node(() => simulated(null));
    await createRelayRpc(SECRET_RPC_URL).simulate(WIRE);
    expect(calls).toMatchObject([
      {
        method: "simulateTransaction",
        params: [
          WIRE,
          { encoding: "base64", sigVerify: false, commitment: "confirmed" },
        ],
      },
    ]);
    // The transaction's own blockhash, never the node's: Bench signs that one.
    expect(
      (calls[0].params as [string, Record<string, unknown>])[1]
    ).not.toHaveProperty("replaceRecentBlockhash");
  });

  test("a recent blockhash at confirmed, with the last height it can land at", async () => {
    node(() => ({
      result: {
        context: { slot: 100 },
        value: {
          blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k",
          lastValidBlockHeight: 1_150,
        },
      },
    }));
    expect(await createRelayRpc(SECRET_RPC_URL).latestBlockhash()).toEqual({
      blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k",
      lastValidBlockHeight: 1_150n,
    });
    expect(calls).toMatchObject([
      { method: "getLatestBlockhash", params: [{ commitment: "confirmed" }] },
    ]);
    expect(calls[0].signal).toBeInstanceOf(AbortSignal);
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

  for (const behaviour of ["hangs", "ignores"] as const)
    test(`a blockhash is given up at its time (a transport that ${behaviour === "hangs" ? "heeds" : "ignores"} the abort)`, async () => {
      node(() => behaviour);
      const rpc = createRelayRpc(SECRET_RPC_URL, { blockhashTimeoutMs: 40 });
      const blockhash = await timed(rpc.latestBlockhash());
      expect(blockhash.error).toBeInstanceOf(RelayTimeoutError);
      expect(blockhash.ms).toBeGreaterThanOrEqual(30);
      expect(blockhash.ms).toBeLessThan(1_000);
      expect(calls[0].signal?.aborted).toBe(true);
      expect(String((blockhash.error as Error).message)).not.toContain(
        "api-key"
      );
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

describe("the looks that follow a change after the answer", () => {
  const BLOCKHASH = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash;
  const blockhashAnswer = (valid: boolean): Behaviour => ({
    result: { context: { slot: 100 }, value: valid },
  });

  test("a signature's status: unknown, seen, confirmed or finalized, with the transaction's error", async () => {
    const rpc = createRelayRpc(SECRET_RPC_URL);
    for (const [status, seen] of [
      [null, null],
      [
        { confirmationStatus: "processed", err: null },
        { confirmed: false, err: null },
      ],
      [
        { confirmationStatus: "confirmed", err: null },
        { confirmed: true, err: null },
      ],
      [
        {
          confirmationStatus: "finalized",
          err: { InstructionError: [1, { Custom: 6036 }] },
        },
        { confirmed: true, err: { InstructionError: [1n, { Custom: 6036n }] } },
      ],
    ] as const) {
      fetchSpy?.mockRestore();
      calls = [];
      node(() => statusOf(status));
      expect(await rpc.signatureStatus(SIGNATURE)).toEqual(seen);
      // The recent statuses only, unless asked for the history.
      expect(calls).toMatchObject([
        {
          method: "getSignatureStatuses",
          params: [[SIGNATURE], { searchTransactionHistory: false }],
        },
      ]);
    }
  });

  test("the last look asks the node's history too", async () => {
    node(() => statusOf({ confirmationStatus: "finalized", err: null }));
    const rpc = createRelayRpc(SECRET_RPC_URL);
    expect(
      await rpc.signatureStatus(SIGNATURE, { searchHistory: true })
    ).toEqual({ confirmed: true, err: null });
    expect(calls).toMatchObject([
      {
        method: "getSignatureStatuses",
        params: [[SIGNATURE], { searchTransactionHistory: true }],
      },
    ]);
  });

  test("whether a blockhash can still land, at confirmed", async () => {
    for (const valid of [true, false]) {
      fetchSpy?.mockRestore();
      calls = [];
      node(() => blockhashAnswer(valid));
      expect(
        await createRelayRpc(SECRET_RPC_URL).blockhashValid(BLOCKHASH)
      ).toBe(valid);
      expect(calls).toMatchObject([
        {
          method: "isBlockhashValid",
          params: [BLOCKHASH, { commitment: "confirmed" }],
        },
      ]);
    }
  });

  test("N-22: whether a blockhash can still land, with the slot the node answered at; held to a slot, a node behind it is no answer", async () => {
    node(() => blockhashAnswer(false));
    const rpc = createRelayRpc(SECRET_RPC_URL);
    expect(await rpc.blockhashValidAt(BLOCKHASH)).toEqual({
      valid: false,
      slot: 100n,
    });
    // The node answers at slot 100: held to 100 it counts, held to 101 it
    // says nothing.
    expect(await rpc.blockhashValid(BLOCKHASH, { minContextSlot: 100n })).toBe(
      false
    );
    const behind = await timed(
      rpc.blockhashValid(BLOCKHASH, { minContextSlot: 101n })
    );
    expect(behind.error).toBeInstanceOf(RelayBehindError);
    expect(calls).toHaveLength(3);
    for (const call of calls)
      expect(call).toMatchObject({
        method: "isBlockhashValid",
        params: [BLOCKHASH, { commitment: "confirmed" }],
      });
  });

  for (const behaviour of ["hangs", "ignores"] as const)
    test(`each look is given up at a poll's time, 10 seconds by default (a transport that ${behaviour === "hangs" ? "heeds" : "ignores"} the abort)`, async () => {
      node(() => behaviour);
      const rpc = createRelayRpc(SECRET_RPC_URL, { statusTimeoutMs: 50 });
      for (const look of [
        () => rpc.signatureStatus(SIGNATURE),
        () => rpc.signatureStatus(SIGNATURE, { searchHistory: true }),
        () => rpc.blockhashValid(BLOCKHASH),
      ]) {
        const result = await timed(look());
        expect(result.error).toBeInstanceOf(RelayTimeoutError);
        expect(result.ms).toBeGreaterThanOrEqual(40);
        expect(result.ms).toBeLessThan(1_000);
        expect(String((result.error as Error).message)).not.toContain(
          "api-key"
        );
      }
      for (const call of calls) expect(call.signal?.aborted).toBe(true);
    });

  test("a caller with less time left gives a look less, and never more than a poll's", async () => {
    node(() => "hangs");
    const rpc = createRelayRpc(SECRET_RPC_URL, { statusTimeoutMs: 400 });
    // Less than a poll's time: the caller's.
    const short = await timed(
      rpc.signatureStatus(SIGNATURE, { timeoutMs: 40 })
    );
    expect(short.error).toBeInstanceOf(RelayTimeoutError);
    expect(short.ms).toBeLessThan(300);
    const shortValid = await timed(
      rpc.blockhashValid(BLOCKHASH, { timeoutMs: 40 })
    );
    expect(shortValid.error).toBeInstanceOf(RelayTimeoutError);
    expect(shortValid.ms).toBeLessThan(300);
    // More than a poll's time, or no time at all: a poll's, and a
    // millisecond at the least.
    const long = await timed(
      rpc.blockhashValid(BLOCKHASH, { timeoutMs: 60_000 })
    );
    expect(long.error).toBeInstanceOf(RelayTimeoutError);
    expect(long.ms).toBeGreaterThanOrEqual(350);
    expect(long.ms).toBeLessThan(2_000);
    const none = await timed(rpc.signatureStatus(SIGNATURE, { timeoutMs: -5 }));
    expect(none.error).toBeInstanceOf(RelayTimeoutError);
    expect(none.ms).toBeLessThan(300);
  });

  test("a look that fails for another reason passes the failure on: its caller decides", async () => {
    node(() => ({ error: "down" }));
    const rpc = createRelayRpc(SECRET_RPC_URL);
    for (const look of [
      () => rpc.signatureStatus(SIGNATURE),
      () => rpc.blockhashValid(BLOCKHASH),
    ]) {
      const result = await timed(look());
      expect(result.error).toBeInstanceOf(Error);
      expect(result.error).not.toBeInstanceOf(RelayTimeoutError);
    }
  });
});

describe("reads held to a slot (createSlotReader; N-17, N-23)", () => {
  const ACCOUNT = "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Address;
  const OWNER = "11111111111111111111111111111111" as Address;
  const info = (slot: number) => ({
    result: {
      context: { slot },
      value: {
        data: ["AQID", "base64"],
        executable: false,
        lamports: 5,
        owner: OWNER,
        rentEpoch: 0,
        space: 3,
      },
    },
  });

  test("one account and several, at confirmed, asking the node for the slot; the account as the chain has it", async () => {
    node((method) =>
      method === "getAccountInfo"
        ? info(200)
        : {
            result: {
              context: { slot: 200 },
              value: [info(200).result.value, null],
            },
          }
    );
    const at = createSlotReader(SECRET_RPC_URL)(200n);
    expect(await at.getAccount(ACCOUNT)).toEqual({
      address: ACCOUNT,
      owner: OWNER,
      lamports: 5n,
      executable: false,
      data: new Uint8Array([1, 2, 3]),
    });
    expect(await at.getAccounts([ACCOUNT, OWNER])).toEqual([
      {
        address: ACCOUNT,
        owner: OWNER,
        lamports: 5n,
        executable: false,
        data: new Uint8Array([1, 2, 3]),
      },
      null,
    ]);
    expect(calls).toMatchObject([
      {
        method: "getAccountInfo",
        params: [
          ACCOUNT,
          { encoding: "base64", commitment: "confirmed", minContextSlot: 200 },
        ],
      },
      {
        method: "getMultipleAccounts",
        params: [
          [ACCOUNT, OWNER],
          { encoding: "base64", commitment: "confirmed", minContextSlot: 200 },
        ],
      },
    ]);
  });

  test("a node behind the slot, also one that ignored the request's own minContextSlot, is no answer; a request refused for another reason is passed on", async () => {
    node((method) =>
      method === "getAccountInfo"
        ? info(199)
        : {
            result: { context: { slot: 199 }, value: [null] },
          }
    );
    const at = createSlotReader(SECRET_RPC_URL)(200n);
    expect((await timed(at.getAccount(ACCOUNT))).error).toBeInstanceOf(
      RelayBehindError
    );
    expect((await timed(at.getAccounts([ACCOUNT]))).error).toBeInstanceOf(
      RelayBehindError
    );
    fetchSpy?.mockRestore();
    node(() => ({ error: "down" }));
    const refused = await timed(
      createSlotReader(SECRET_RPC_URL)(200n).getAccount(ACCOUNT)
    );
    // Passed on as it came, as every reader's: its callers never log it.
    expect(refused.error).toBeInstanceOf(Error);
    expect(refused.error).not.toBeInstanceOf(RelayBehindError);
  });

  test("each read within its time limit", async () => {
    node(() => "ignores");
    const read = await timed(
      createSlotReader(SECRET_RPC_URL, { timeoutMs: 50 })(1n).getAccount(
        ACCOUNT
      )
    );
    expect(read.error).toBeInstanceOf(RelayTimeoutError);
    expect(read.ms).toBeLessThan(1_000);
  });
});
