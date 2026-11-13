import { describe, expect, test } from "bun:test";
import { address, type Address, type Blockhash } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalEncoder,
  getGlobalSize,
  getPullKeysEncoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import type { PullChainReader } from "../pull/chain";
import type { PullPageConfig } from "../pull/client";
import { fetchMyTokenConfig, loadMyToken } from "./load";

const OWNER = address("7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a");
const MINT = address("So11111111111111111111111111111111111111112");
const CONFIG: PullPageConfig = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t"),
  rpId: "localhost",
  origin: "http://localhost:3002",
  tip: null,
};
const NO_KEY = new Uint8Array(33);

/** The chain as a map: what the page's reader finds where. */
function chain() {
  const accounts = new Map<string, { owner: Address; data: Uint8Array }>();
  const reader: PullChainReader = {
    account: async (at) => accounts.get(at) ?? null,
    latestBlockhash: async () => ({
      blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
      lastValidBlockHeight: 1n,
    }),
  };
  const write = (at: Address, data: Uint8Array) =>
    accounts.set(at, { owner: BENCH_PROGRAM_ADDRESS, data });
  return {
    reader,
    accounts,
    async sale(presaleTotal = 20_000_000n) {
      const [at] = await findTokenStatePda({ owner: OWNER });
      write(
        at,
        Uint8Array.from(
          getTokenStateEncoder().encode({
            owner: OWNER,
            mint: MINT,
            number: 9,
            phase: SalePhase.Open,
            createdAt: 1_794_000_000n,
            bump: 255,
            tokenVaultBump: 255,
            saleVaultBump: 255,
            presaleTotal,
            depositors: 1,
            closedAt: 0n,
            reopenedAt: 0n,
            reserved: new Uint8Array(36),
          })
        )
      );
    },
    async keys() {
      const [at] = await findPullKeysPda({ owner: OWNER });
      write(
        at,
        Uint8Array.from(
          getPullKeysEncoder().encode({
            owner: OWNER,
            keys: [new Uint8Array(33).fill(2), NO_KEY, NO_KEY, NO_KEY],
            keyCount: 1,
            counter: 1n,
            recoveryKey: NO_KEY,
            recoveryStartedAt: 0n,
            bump: 254,
          })
        )
      );
    },
    async launches(open: boolean) {
      const [at] = await findGlobalPda();
      const base = getGlobalDecoder().decode(new Uint8Array(getGlobalSize()));
      write(
        at,
        Uint8Array.from(
          getGlobalEncoder().encode({ ...base, launchesOpen: open })
        )
      );
    },
  };
}

describe("what My Token reads", () => {
  test("a sale with a passkey set up, launches open, and when it was read", async () => {
    const c = chain();
    await c.sale();
    await c.keys();
    await c.launches(true);
    const read = await loadMyToken(c.reader, CONFIG, OWNER, () => 42);
    expect(read).toEqual({
      readiness: {
        status: "not-live",
        mint: MINT,
        sale: {
          number: 9,
          phase: SalePhase.Open,
          closedAt: 0n,
          reopenedAt: 0n,
          presaleTotal: 20_000_000n,
          depositors: 1,
        },
      },
      hasPasskey: true,
      launchesOpen: true,
      loadedAt: 42,
    });
  });

  test("no passkey; launches not open; settings that aren't the program's", async () => {
    const c = chain();
    await c.sale();
    await c.launches(false);
    let read = await loadMyToken(c.reader, CONFIG, OWNER);
    expect(read).toMatchObject({ hasPasskey: false, launchesOpen: false });
    const [at] = await findGlobalPda();
    c.accounts.set(at, {
      owner: address("11111111111111111111111111111111"),
      data: c.accounts.get(at)!.data,
    });
    read = await loadMyToken(c.reader, CONFIG, OWNER);
    expect(read.launchesOpen).toBeNull();
    c.accounts.delete(at);
    expect(
      (await loadMyToken(c.reader, CONFIG, OWNER)).launchesOpen
    ).toBeNull();
  });

  test("no token yet", async () => {
    const c = chain();
    const read = await loadMyToken(c.reader, CONFIG, OWNER);
    expect(read.readiness).toEqual({ status: "no-token" });
    expect(read.hasPasskey).toBe(false);
  });
});

describe("the pull's public config", () => {
  const answering =
    (status: number, body: unknown) => async (): Promise<Response> =>
      new Response(JSON.stringify(body), { status });

  test("read in full", async () => {
    expect(
      await fetchMyTokenConfig(
        answering(200, {
          rpcUrl: "https://api.devnet.solana.com",
          programId: BENCH_PROGRAM_ADDRESS,
          benchPayer: CONFIG.benchPayer,
          rpId: "localhost",
          origin: "http://localhost:3002",
          tip: { lamports: "100000" },
          cluster: "devnet",
        })
      )
    ).toEqual({
      rpcUrl: "https://api.devnet.solana.com",
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer: CONFIG.benchPayer,
      rpId: "localhost",
      origin: "http://localhost:3002",
      tip: { lamports: "100000" },
    });
  });

  test("a config that names another program than this page's is refused: the browser's checks don't take their program from Bench", async () => {
    await expect(
      fetchMyTokenConfig(
        answering(200, {
          rpcUrl: "https://api.devnet.solana.com",
          programId: "11111111111111111111111111111111",
          benchPayer: CONFIG.benchPayer,
          rpId: "localhost",
          origin: "http://localhost:3002",
          tip: null,
        })
      )
    ).rejects.toThrow("another program");
  });

  test("an answer that isn't one is an error", async () => {
    await expect(fetchMyTokenConfig(answering(503, {}))).rejects.toThrow();
    await expect(
      fetchMyTokenConfig(
        answering(200, { rpcUrl: "x", programId: "not an address" })
      )
    ).rejects.toThrow();
  });
});
