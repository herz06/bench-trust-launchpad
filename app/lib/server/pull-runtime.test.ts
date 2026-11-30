import { afterAll, describe, expect, mock, test } from "bun:test";
import {
  generateKeyPair,
  getAddressFromPublicKey,
  signBytes,
  type Address,
} from "@solana/kit";
import { SECRET_RPC_URL } from "./test-env";

// Bench's payer from memory instead of a keypair file. A module mock stays
// in place for every test file that runs after this one, and the order of
// the files isn't fixed. So the mock keeps the module's other exports, and
// the real module is put back when this file is done.
const realBenchPayer = { ...(await import("./bench-payer")) };
const keys = await generateKeyPair();
const payerAddress = await getAddressFromPublicKey(keys.publicKey);
mock.module("./bench-payer", () => ({
  ...realBenchPayer,
  benchPayer: async () => ({
    address: payerAddress,
    sign: (message: Uint8Array) => signBytes(keys.privateKey, message),
  }),
}));
afterAll(() => {
  mock.module("./bench-payer", () => realBenchPayer);
});
const { GET } = await import("@/app/api/pull/config/route");
const { CLUSTERS } = await import("./env");
const {
  allowPullRelay,
  createPullRelayDependencies,
  createPullRpc,
  PULL_PATHS,
} = await import("./pull-runtime");

describe("GET /api/pull/config", () => {
  test("public values only; no tip where pulls don't go through Jito", async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      cluster: "localnet",
      rpcUrl: "http://localhost:8899",
      programId: "5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t",
      benchPayer: payerAddress,
      rpId: "localhost",
      origin: "http://localhost:3002",
      tip: null,
    });
    expect(JSON.stringify(body)).not.toContain(
      new URL(SECRET_RPC_URL).searchParams.get("api-key")
    );
  });
});

describe("how a pull reaches each cluster", () => {
  test("every cluster has a path; localnet and devnet have no Jito; mainnet's pulls go as Jito bundles and no other way", () => {
    expect(Object.keys(PULL_PATHS).sort()).toEqual([...CLUSTERS].sort());
    expect(PULL_PATHS.localnet).toBe("plain");
    expect(PULL_PATHS.devnet).toBe("plain");
    expect(PULL_PATHS.mainnet).toBe("jito");
  });

  test("the relay's dependencies for this server: no tip on the plain path", async () => {
    const deps = await createPullRelayDependencies();
    expect(deps.tip).toBe(false);
    expect(deps.benchPayer.address).toBe(payerAddress);
    expect(deps.allow).toBe(allowPullRelay);
  });

  test("five relayed pulls per member in ten minutes", () => {
    const member = "22222222-2222-4222-8222-222222222222";
    for (let i = 0; i < 5; i++) expect(allowPullRelay(member)).toBe(true);
    expect(allowPullRelay(member)).toBe(false);
    expect(allowPullRelay("33333333-3333-4333-8333-333333333333")).toBe(true);
  });
});

describe("the simulation the relay asks Bench's RPC for", () => {
  const WIRE = "AQID" as Parameters<
    ReturnType<typeof createPullRpc>["simulate"]
  >[0];

  /** A node that answers one simulateTransaction with `value`, and keeps what it was asked. */
  async function simulatedBy(
    value: Record<string, unknown>,
    watch?: readonly Address[]
  ) {
    const asked: { method: string; params: unknown[] }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      asked.push(body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { context: { slot: 1 }, value },
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      const rpc = createPullRpc("http://rpc.test");
      const answer = await (watch
        ? rpc.simulate(WIRE, payerAddress, watch)
        : rpc.simulate(WIRE, payerAddress));
      return { answer, asked };
    } finally {
      globalThis.fetch = real;
    }
  }
  const base = {
    err: null,
    logs: ["Program log: ok"],
    accounts: [
      {
        lamports: 4_999_000,
        owner: "11111111111111111111111111111111",
        data: ["", "base64"],
        executable: false,
        rentEpoch: 0,
        space: 0,
      },
    ],
    unitsConsumed: 160_000,
    returnData: null,
  };

  test("unsigned by Bench, at confirmed, with bench_payer's account after the pull, and the node's balances where it gives them (Agave)", async () => {
    const { answer, asked } = await simulatedBy({
      ...base,
      fee: 15_000,
      preBalances: [5_000_000, 4_999_000, 1],
      postBalances: [4_985_000, 4_999_000, 1],
    });
    expect(asked).toHaveLength(1);
    expect(asked[0].method).toBe("simulateTransaction");
    expect(asked[0].params).toEqual([
      WIRE,
      {
        encoding: "base64",
        sigVerify: false,
        commitment: "confirmed",
        accounts: { addresses: [payerAddress], encoding: "base64" },
      },
    ]);
    expect(answer).toEqual({
      err: null,
      logs: ["Program log: ok"],
      balances: {
        before: [5_000_000n, 4_999_000n, 1n],
        after: [4_985_000n, 4_999_000n, 1n],
      },
      benchPayerAfter: 4_999_000n,
    });
  });

  test("a node that gives no balances (Surfpool), or leaves them out (before Agave 3.0): bench_payer's account after is all", async () => {
    for (const value of [
      { ...base, preBalances: null, postBalances: null },
      base,
    ]) {
      const { answer } = await simulatedBy(value);
      expect(answer.balances).toBeNull();
      expect(answer.benchPayerAfter).toBe(4_999_000n);
    }
    const { answer } = await simulatedBy({ ...base, accounts: [null] });
    expect(answer.benchPayerAfter).toBeNull();
  });

  test("a DLMM Pro pull: the temporary order's three accounts after the pull are asked for too, an account closed read as 0; without a watch list nothing more is asked or answered", async () => {
    const ORDER = [
      "11111111111111111111111111111112",
      "SysvarRent111111111111111111111111111111111",
      "SysvarC1ock11111111111111111111111111111111",
    ] as Address[];
    const account = (lamports: number) => ({ ...base.accounts[0], lamports });
    const { answer, asked } = await simulatedBy(
      { ...base, accounts: [account(4_999_000), account(7), null, account(9)] },
      ORDER
    );
    expect(asked[0].params[1]).toMatchObject({
      accounts: { addresses: [payerAddress, ...ORDER], encoding: "base64" },
    });
    expect(answer.benchPayerAfter).toBe(4_999_000n);
    expect(answer.watchedAfter).toEqual([7n, 0n, 9n]);
    // A node that answers no accounts says nothing of them either.
    const none = await simulatedBy({ ...base, accounts: null }, ORDER);
    expect(none.answer.watchedAfter).toBeNull();
    // Nothing to watch: bench_payer alone, and no such key.
    const alone = await simulatedBy(base);
    expect(alone.asked[0].params[1]).toMatchObject({
      accounts: { addresses: [payerAddress] },
    });
    expect("watchedAfter" in alone.answer).toBe(false);
  });
});

describe("N-20 (C): whether the pull's blockhash can still land, held to a slot", () => {
  const BLOCKHASH =
    "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Parameters<
      NonNullable<ReturnType<typeof createPullRpc>["blockhashValid"]>
    >[0];

  test("isBlockhashValid at confirmed; a node at the slot answers, one behind it is no answer", async () => {
    const asked: { method: string; params: unknown[] }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      asked.push(body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { context: { slot: 500 }, value: true },
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      const rpc = createPullRpc("http://rpc.test");
      expect(
        await rpc.blockhashValid!(BLOCKHASH, { minContextSlot: 500n })
      ).toBe(true);
      await expect(
        rpc.blockhashValid!(BLOCKHASH, { minContextSlot: 501n })
      ).rejects.toThrow(
        "The node hasn't reached the slot the look was held to"
      );
      expect(asked.map((request) => request.method)).toEqual([
        "isBlockhashValid",
        "isBlockhashValid",
      ]);
      expect(asked[0].params).toEqual([BLOCKHASH, { commitment: "confirmed" }]);
    } finally {
      globalThis.fetch = real;
    }
  });
});
