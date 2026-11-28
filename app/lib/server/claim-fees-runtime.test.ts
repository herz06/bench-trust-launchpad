import { SECRET_RPC_URL } from "./test-env";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import {
  getBase58Decoder,
  type Base64EncodedWireTransaction,
  type Signature,
} from "@solana/kit";
import {
  allowClaimFeesPrepare,
  allowClaimFeesRelay,
  claimFeesInFlight,
  createClaimFeesRpc,
} from "./claim-fees-runtime";
import { RelayTimeoutError } from "./relay-rpc";
import { limitersFollowSystemTime } from "./test-clock";

let fetchSpy: ReturnType<typeof spyOn> | undefined;
let undoClock: () => void;

beforeEach(() => {
  undoClock = limitersFollowSystemTime();
});

afterEach(() => {
  undoClock();
  setSystemTime();
  fetchSpy?.mockRestore();
  fetchSpy = undefined;
});

/** A member nobody has counted yet: the limiters live as long as the process. */
const newMember = () => crypto.randomUUID();

describe("the claim's rate limits", () => {
  test("ten prepared and ten relayed claims per member, counted apart", () => {
    const member = newMember();
    const other = newMember();
    for (let i = 0; i < 10; i++)
      expect(allowClaimFeesPrepare(member)).toBe(true);
    expect(allowClaimFeesPrepare(member)).toBe(false);
    // Another member, and the relay's own budget, are untouched.
    expect(allowClaimFeesPrepare(other)).toBe(true);
    for (let i = 0; i < 10; i++) expect(allowClaimFeesRelay(member)).toBe(true);
    expect(allowClaimFeesRelay(member)).toBe(false);
    expect(allowClaimFeesRelay(other)).toBe(true);
  });

  test("in ten minutes: then both start over", () => {
    const start = new Date("2026-11-10T12:00:00Z");
    setSystemTime(start);
    const member = newMember();
    for (const allow of [allowClaimFeesPrepare, allowClaimFeesRelay]) {
      for (let i = 0; i < 10; i++) expect(allow(member)).toBe(true);
      expect(allow(member)).toBe(false);
    }
    setSystemTime(new Date(start.getTime() + 10 * 60_000 - 1));
    expect(allowClaimFeesPrepare(member)).toBe(false);
    expect(allowClaimFeesRelay(member)).toBe(false);
    setSystemTime(new Date(start.getTime() + 10 * 60_000));
    expect(allowClaimFeesPrepare(member)).toBe(true);
    expect(allowClaimFeesRelay(member)).toBe(true);
  });
});

describe("one relayed claim per member at a time", () => {
  test("a second one is turned away until the first has ended; other members aren't held up", () => {
    const member = newMember();
    const other = newMember();
    expect(claimFeesInFlight.begin(member)).toBe(true);
    expect(claimFeesInFlight.begin(member)).toBe(false);
    expect(claimFeesInFlight.begin(other)).toBe(true);
    claimFeesInFlight.end(member);
    expect(claimFeesInFlight.begin(member)).toBe(true);
    // Ending twice, or what never began, changes nothing for anyone else.
    claimFeesInFlight.end(member);
    claimFeesInFlight.end(member);
    expect(claimFeesInFlight.begin(other)).toBe(false);
    claimFeesInFlight.end(other);
  });
});

describe("the claim's RPC calls", () => {
  const WIRE = "AQID" as Base64EncodedWireTransaction;
  const SIGNATURE = getBase58Decoder().decode(
    new Uint8Array(64).fill(7)
  ) as Signature;

  /** A node that never answers, and the requests it was sent. */
  function hangingNode() {
    const calls: {
      method: string;
      params: unknown;
      signal?: AbortSignal | null;
    }[] = [];
    fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      if (String(input) !== SECRET_RPC_URL)
        throw new Error("A request left for somewhere else");
      const body = JSON.parse(String(init?.body)) as {
        method: string;
        params: unknown;
      };
      calls.push({ ...body, signal: init?.signal });
      return new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError"))
        )
      );
    }) as typeof fetch);
    return calls;
  }

  test("a node that hangs is given up at each request's time: it can't hold a member's claim, and their turn at the relay, for minutes", async () => {
    const calls = hangingNode();
    const rpc = createClaimFeesRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: 40,
      simulateTimeoutMs: 40,
      sendTimeoutMs: 40,
      statusTimeoutMs: 20,
      confirmTimeoutMs: 80,
      pollIntervalMs: 1,
    });
    for (const request of [
      () => rpc.latestBlockhash(),
      () => rpc.simulate(WIRE),
      () => rpc.send(WIRE),
      () => rpc.confirm(SIGNATURE),
    ]) {
      const started = Date.now();
      const error = await request().then(
        () => null,
        (caught: unknown) => caught
      );
      expect(error).toBeInstanceOf(Error);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect((error as Error).message).not.toContain("api-key");
    }
    expect(calls.slice(0, 3).map((call) => call.method)).toEqual([
      "getLatestBlockhash",
      "simulateTransaction",
      "sendTransaction",
    ]);
    // The simulation checks no signature: Bench's isn't there yet.
    expect(calls[1].params).toMatchObject([WIRE, { sigVerify: false }]);
    for (const call of calls) expect(call.signal?.aborted).toBe(true);
  });

  test("the blockhash and the simulation fail as the node's time running out, nothing else", async () => {
    hangingNode();
    const rpc = createClaimFeesRpc(SECRET_RPC_URL, {
      blockhashTimeoutMs: 30,
      simulateTimeoutMs: 30,
    });
    // Taken through then(): a request without a limit would leave
    // expect().rejects waiting past the test's own time.
    for (const request of [
      () => rpc.latestBlockhash(),
      () => rpc.simulate(WIRE),
    ])
      expect(
        await request().then(
          () => null,
          (caught: unknown) => caught
        )
      ).toBeInstanceOf(RelayTimeoutError);
  });
});

describe("the claim's routes", () => {
  test("answer POST, and refuse another origin before any session, key or chain", async () => {
    const { POST: prepare } =
      await import("@/app/api/claim-fees/prepare/route");
    const { POST: relay } = await import("@/app/api/claim-fees/relay/route");
    for (const [post, body] of [
      [prepare, {}],
      [relay, { transaction: "AAAA" }],
    ] as const) {
      const response = await post(
        new Request("http://localhost:3002/api/claim-fees/x", {
          method: "POST",
          headers: {
            origin: "https://evil.example",
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        })
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: {
          code: "forbidden",
          message: "Send claim requests from Bench's own page",
        },
      });
    }
  });
});
