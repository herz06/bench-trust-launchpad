/**
 * What a page loads so a pull is ready: the owner's live token, its pool from
 * the launch record and the pool's accounts from the token's DLMM Pro
 * record, the registered pull keys with their counter, a blockhash, the
 * chain's clock and what the owner's wallet holds against its minimum; and
 * what it says when the owner can't pull. Against accounts encoded as the
 * program writes them, the pool as the real program's recorded run left it
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), in a fake
 * reader:
 *   bun test app/lib/pull
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getBase64Decoder,
  getProgramDerivedAddress,
  type Address,
  type Blockhash,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getDlmmPoolEncoder,
  getGlobalDecoder,
  getGlobalEncoder,
  getGlobalSize,
  getLaunchRecordEncoder,
  getPullKeysEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import {
  dlmmPoolAccountsOf,
  findDlmmPoolRecordAddress,
} from "../dlmm/bench-addresses";
import { DLMM_ACTION_GROUP } from "../dlmm/circuit-breaker";
import {
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { poolOfTokenState } from "../dlmm/test-pools";
import {
  ALL_GROUPS_OFF,
  groupsOff,
  meteorasSwitchData,
} from "../dlmm/test-switch";
import { RECORDED_DLMM_CONFIG } from "../server/test-dlmm-launch";
import { createSoftwarePasskeyFromSeed } from "../pull-keys/software-passkey.dev";
import {
  createPullChainReader,
  loadPullInput,
  readChainTime,
  readPullKeysState,
  type PullChainReader,
} from "./chain";
import type { PullPageConfig } from "./client";

const ORIGIN = "http://localhost:3002";
const owner = address("7Yz5mVEGoR9YEnmQTMPZPqQ6Xc7pLRLqqSJbKqz9T6nV");
const stranger = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
/** A token the real program launched on DLMM Pro, as the record has it. */
const RECORDED = vectors.tokens.find((token) => token.name === "life")!;
/** The pool as it stood at the record's first claim. */
const RECORDED_POOL = vectors.claims[0].pool;
const mint: Address = address(RECORDED.mint);
/** The pool's accounts as the token's DLMM Pro record names them. */
const ACCOUNTS = await dlmmPoolAccountsOf({
  pool: address(RECORDED.pool),
  oracle: address(RECORDED.oracle),
  reserveX: address(RECORDED.reserveX),
  reserveY: address(RECORDED.reserveY),
  position: address(RECORDED.position),
  positionNftAccount: address(RECORDED.positionNftAccount),
  tickArrayLower: address(RECORDED.floorTickArray),
  tickArrayUpper: address(RECORDED.topTickArray),
});
const pool: Address = ACCOUNTS.pool;
const position = ACCOUNTS.position;
const BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" as Blockhash;
const NO_KEY = new Uint8Array(33);
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const SYSVARS = address("Sysvar1111111111111111111111111111111111111");
const SYSTEM = address("11111111111111111111111111111111");
/** The chain's clock in these tests: far from any device's, so a device clock can't stand in for it. */
const CHAIN_TIME = 1_800_000_123n;
/** A wallet's rent minimum at 5,080 lamports a byte, as on devnet and mainnet. */
const WALLET_MINIMUM = 650_240n;

/** The Clock sysvar's 40 bytes, with `unixTimestamp` in its last 8 (the rest as a cluster has them). */
function clockData(unixTimestamp: bigint): Uint8Array {
  const data = new Uint8Array(40);
  const view = new DataView(data.buffer);
  view.setBigUint64(0, 400_000_000n, true); // slot
  view.setBigInt64(8, unixTimestamp - 90_000n, true); // the epoch's start
  view.setBigUint64(16, 900n, true); // epoch
  view.setBigUint64(24, 901n, true); // leader schedule epoch
  view.setBigInt64(32, unixTimestamp, true);
  return data;
}

const config: PullPageConfig = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: stranger,
  rpId: "localhost",
  origin: ORIGIN,
  tip: null,
};
const first = await createSoftwarePasskeyFromSeed(ORIGIN, "the owner");
const second = await createSoftwarePasskeyFromSeed(ORIGIN, "a second");

/** A chain of accounts the program wrote, with its clock, and how often the blockhash was asked for. */
function chain() {
  const accounts = new Map<
    Address,
    { owner: Address; lamports: bigint; data: Uint8Array }
  >();
  accounts.set(CLOCK, {
    owner: SYSVARS,
    lamports: 1_169_280n,
    data: clockData(CHAIN_TIME),
  });
  let blockhashes = 0;
  const reader: PullChainReader = {
    account: async (at) => accounts.get(at) ?? null,
    latestBlockhash: async () => {
      blockhashes += 1;
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
    },
    walletMinimum: async () => WALLET_MINIMUM,
  };
  const write = (
    at: Address,
    data: Uint8Array,
    programId: Address = BENCH_PROGRAM_ADDRESS
  ) => accounts.set(at, { owner: programId, lamports: 1_000_000n, data });

  return {
    reader,
    accounts,
    blockhashes: () => blockhashes,
    /** The owner's wallet, holding `lamports`. */
    wallet(lamports: bigint) {
      accounts.set(owner, { owner: SYSTEM, lamports, data: new Uint8Array() });
    },
    async token(phase: SalePhase, of: Address = owner) {
      const [at] = await findTokenStatePda({ owner });
      write(
        at,
        Uint8Array.from(
          getTokenStateEncoder().encode({
            owner: of,
            mint,
            number: 10,
            phase,
            createdAt: 1_794_000_000n,
            bump: 255,
            tokenVaultBump: 255,
            saleVaultBump: 255,
            presaleTotal: 30_000_001n,
            depositors: 2,
            closedAt: 1_794_100_000n,
            reopenedAt: 0n,
            reserved: new Uint8Array(36),
          })
        )
      );
    },
    /** A retired token's launch record: it names the AMM Bench left (0), as devnet's retired tokens' do. */
    async retiredRecord(fields: { pulls?: number } = {}) {
      const [at] = await getProgramDerivedAddress({
        programAddress: BENCH_PROGRAM_ADDRESS,
        seeds: [LAUNCH_SEED, getAddressEncoder().encode(mint)],
      });
      write(
        at,
        Uint8Array.from(
          getLaunchRecordEncoder().encode({
            mint,
            pool,
            position,
            launchedAt: 1_794_100_600n,
            tokensBought: 1_000_000n,
            unpaidTickets: 0,
            bump: 255,
            payoutVaultBump: 255,
            positionNftMintBump: 255,
            restartPending: false,
            pulls: fields.pulls ?? 0,
            lastPullAt: 0n,
            amm: 0,
            filledTotal: 0n,
            parkedTokens: 0n,
            reserved: new Uint8Array(34),
          })
        )
      );
      return at;
    },
    /**
     * The token's launch record on DLMM Pro, its DLMM Pro record naming the
     * pool's accounts (as `dlmm_create_pool` writes it), and its pool, owned
     * by DLMM Pro, as the recorded run left it.
     */
    async dlmmRecord(fields: { pulls?: number } = {}) {
      const [at] = await getProgramDerivedAddress({
        programAddress: BENCH_PROGRAM_ADDRESS,
        seeds: [LAUNCH_SEED, getAddressEncoder().encode(mint)],
      });
      write(
        at,
        Uint8Array.from(
          getLaunchRecordEncoder().encode({
            mint,
            pool,
            position,
            launchedAt: 1_794_100_600n,
            tokensBought: 1_000_000n,
            unpaidTickets: 0,
            bump: 255,
            payoutVaultBump: 255,
            positionNftMintBump: 255,
            // `dlmm_launch` writes false, and nothing sets it on DLMM Pro.
            restartPending: false,
            pulls: fields.pulls ?? 0,
            lastPullAt: 0n,
            amm: AMM_DLMM_PRO,
            filledTotal: 0n,
            parkedTokens: 0n,
            reserved: new Uint8Array(34),
          })
        )
      );
      write(
        await findDlmmPoolRecordAddress(mint),
        Uint8Array.from(
          getDlmmPoolEncoder().encode({
            mint,
            pool,
            oracle: ACCOUNTS.oracle,
            reserveX: ACCOUNTS.reserveX,
            reserveY: ACCOUNTS.reserveY,
            position,
            positionNftAccount: ACCOUNTS.positionNftAccount,
            tickArrayLower: ACCOUNTS.tickArrayLower,
            tickArrayUpper: ACCOUNTS.tickArrayUpper,
            floorSqrtPrice: BigInt(vectors.template.floorSqrtPrice),
            floorTick: vectors.template.floorTick,
            topTick: vectors.template.topTick,
            tickSpacing: vectors.template.tickSpacing,
            orderLamports: BigInt(vectors.template.orderLamports),
            orderSaleTokens: BigInt(vectors.template.orderSaleTokens),
            createdAt: 1_794_100_500n,
            bump: 255,
            positionNftMintBump: 255,
            orderNftMintBump: 255,
            config: RECORDED_DLMM_CONFIG,
            reserved: new Uint8Array(32),
          })
        )
      );
      const [tokenState] = await findTokenStatePda({ owner });
      write(
        pool,
        poolOfTokenState(
          new Uint8Array(Buffer.from(RECORDED_POOL, "base64")),
          tokenState
        ),
        DLMM_PRO_PROGRAM_ADDRESS
      );
      return at;
    },
    async keys(
      fields: {
        keys?: Uint8Array[];
        counter?: bigint;
        recoveryKey?: Uint8Array;
        recoveryStartedAt?: bigint;
        of?: Address;
        programId?: Address;
      } = {}
    ) {
      const [at] = await findPullKeysPda({ owner });
      const keys = fields.keys ?? [first.publicKey, second.publicKey];
      write(
        at,
        Uint8Array.from(
          getPullKeysEncoder().encode({
            owner: fields.of ?? owner,
            keys: [...keys, NO_KEY, NO_KEY, NO_KEY, NO_KEY].slice(0, 4),
            keyCount: keys.length,
            counter: fields.counter ?? 7n,
            recoveryKey: fields.recoveryKey ?? NO_KEY,
            recoveryStartedAt: fields.recoveryStartedAt ?? 0n,
            bump: 254,
          })
        ),
        fields.programId
      );
      return at;
    },
    /** Bench's settings, naming `benchPayer` as Bench's payer. */
    async global(
      benchPayer: Address,
      programId: Address = BENCH_PROGRAM_ADDRESS
    ) {
      const [at] = await findGlobalPda();
      const base = getGlobalDecoder().decode(new Uint8Array(getGlobalSize()));
      write(
        at,
        Uint8Array.from(getGlobalEncoder().encode({ ...base, benchPayer })),
        programId
      );
    },
  };
}

describe("loadPullInput", () => {
  test("a live token with pull keys is ready: the pool from the launch record, the keys in use, their counter, a blockhash, the chain's clock and the owner's wallet", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord({ pulls: 2 });
    await c.keys({ counter: 9n });
    c.wallet(2_000_000n);
    await c.global(stranger);

    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "ready",
      pulls: 2,
      input: {
        config,
        owner,
        mint,
        pool,
        pullKeys: {
          // Only the keys in use: the unused slots are all zero.
          keys: [first.publicKey, second.publicKey],
          counter: 9n,
          recoveryKey: NO_KEY,
          recoveryStartedAt: 0n,
        },
        lifetime: { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n },
        chainTime: CHAIN_TIME,
        walletLamports: 2_000_000n,
        walletPlain: true,
        walletMinimum: WALLET_MINIMUM,
        // Bench's payer as the program's settings name it.
        benchPayer: stranger,
        // The pool's accounts, from the token's DLMM Pro record.
        dlmm: ACCOUNTS,
      },
    });
    expect(c.blockhashes()).toBe(1);
  });

  test("while Meteora's switch over the whole of DLMM Pro has a group a pull needs off, the pool reads as paused whatever the passkey, with whether fee claims are off too; any other group off, it is ready", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord({ pulls: 2 });
    await c.keys();
    c.wallet(2_000_000n);
    await c.global(stranger);
    const ready = await loadPullInput(c.reader, config, owner);
    expect(ready.status).toBe("ready");
    const switchedTo = (off: bigint) =>
      c.accounts.set(DLMM_POOL_AUTHORITY_ADDRESS, {
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: 1_392_000n,
        data: meteorasSwitchData(off),
      });
    const paused = {
      status: "pool-paused" as const,
      mint,
      pool,
      pulls: 2,
      dlmm: ACCOUNTS,
    };
    const G = DLMM_ACTION_GROUP;
    // Each group a pull needs, alone: fee claims go on.
    for (const group of [
      G.swap,
      G.addLiquidity,
      G.removeLiquidity,
      G.openLimitOrder,
      G.closeLimitOrder,
    ]) {
      switchedTo(groupsOff(group));
      expect(await loadPullInput(c.reader, config, owner)).toEqual(paused);
    }
    // A group a claim needs as well: said beside the pause.
    for (const group of [G.claimFee, G.maintenance]) {
      switchedTo(groupsOff(group));
      expect(await loadPullInput(c.reader, config, owner)).toEqual({
        ...paused,
        claimsPaused: true,
      });
    }
    switchedTo(ALL_GROUPS_OFF);
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      ...paused,
      claimsPaused: true,
    });
    // Without a passkey, the pause is said all the same.
    c.accounts.delete((await findPullKeysPda({ owner }))[0]);
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      ...paused,
      claimsPaused: true,
    });
    await c.keys();
    // Only groups a pull doesn't need: ready.
    switchedTo(
      groupsOff(
        G.claimReward,
        G.positionManagement,
        G.rewardManagement,
        G.createPool
      )
    );
    expect(await loadPullInput(c.reader, config, owner)).toEqual(ready);
    switchedTo(0n);
    expect(await loadPullInput(c.reader, config, owner)).toEqual(ready);
  });

  test("Bench's payer is the one the program's settings name, from the chain, never the config's; none without the program's own settings (the second review's H-37)", async () => {
    const payerOf = async (
      setUp: (c: ReturnType<typeof chain>) => Promise<void>
    ) => {
      const c = chain();
      await c.token(SalePhase.Live);
      await c.dlmmRecord();
      await c.keys();
      await setUp(c);
      const loaded = await loadPullInput(c.reader, config, owner);
      if (loaded.status !== "ready") throw new Error(loaded.status);
      return loaded.input.benchPayer;
    };
    // The settings name someone else than the config: theirs is what counts.
    expect(await payerOf((c) => c.global(owner))).toBe(owner);
    // No settings, or settings that aren't the program's own account.
    expect(await payerOf(async () => {})).toBeNull();
    expect(await payerOf((c) => c.global(stranger, stranger))).toBeNull();
    // Settings that name no payer yet.
    expect(
      await payerOf((c) =>
        c.global(address("11111111111111111111111111111111"))
      )
    ).toBeNull();
  });

  test("an owner's wallet with nothing in it, which the chain doesn't keep, holds 0, and is a plain wallet", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord();
    await c.keys();
    const loaded = await loadPullInput(c.reader, config, owner);
    expect(loaded.status === "ready" && loaded.input.walletLamports).toBe(0n);
    expect(loaded.status === "ready" && loaded.input.walletPlain).toBe(true);
  });

  test("an owner's wallet that a signature of its key changed isn't a plain wallet, whatever it holds: by its program and data", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord();
    await c.keys();
    // Handed to another program, given data, made a nonce account.
    for (const [program, size] of [
      [BENCH_PROGRAM_ADDRESS, 0],
      [SYSTEM, 10],
      [SYSTEM, 80],
    ] as const) {
      c.accounts.set(owner, {
        owner: program,
        lamports: 2_000_000n,
        data: new Uint8Array(size),
      });
      const loaded = await loadPullInput(c.reader, config, owner);
      expect(loaded).toMatchObject({
        status: "ready",
        input: { walletLamports: 2_000_000n, walletPlain: false },
      });
    }
    c.wallet(2_000_000n);
    expect(await loadPullInput(c.reader, config, owner)).toMatchObject({
      status: "ready",
      input: { walletPlain: true },
    });
  });

  test("no pull is made ready without the chain's clock: a read that can't give it fails", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord();
    await c.keys();
    c.accounts.delete(CLOCK);
    expect(loadPullInput(c.reader, config, owner)).rejects.toThrow(
      "The chain's clock can't be read"
    );
  });

  test("a pending recovery comes along, so the page knows which key can approve", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord();
    await c.keys({
      keys: [first.publicKey],
      recoveryKey: second.publicKey,
      recoveryStartedAt: 1_794_200_000n,
    });

    const loaded = await loadPullInput(c.reader, config, owner);
    expect(loaded.status).toBe("ready");
    if (loaded.status !== "ready") return;
    expect(loaded.input.pullKeys).toEqual({
      keys: [first.publicKey],
      counter: 7n,
      recoveryKey: second.publicKey,
      recoveryStartedAt: 1_794_200_000n,
    });
  });

  test("a wallet without a token has nothing to pull, and nothing more is asked", async () => {
    const c = chain();
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "no-token",
    });
    expect(c.blockhashes()).toBe(0);
  });

  test("an account at the token's address that isn't the program's, or names another owner, is no token", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    const [at] = await findTokenStatePda({ owner });
    c.accounts.set(at, { ...c.accounts.get(at)!, owner: stranger });
    expect((await loadPullInput(c.reader, config, owner)).status).toBe(
      "no-token"
    );

    await c.token(SalePhase.Live, stranger);
    expect((await loadPullInput(c.reader, config, owner)).status).toBe(
      "no-token"
    );
  });

  test("a token whose sale is open or closed isn't live yet", async () => {
    for (const phase of [SalePhase.Open, SalePhase.Closed]) {
      const c = chain();
      await c.token(phase);
      await c.keys();
      expect(await loadPullInput(c.reader, config, owner)).toEqual({
        status: "not-live",
        mint,
        // The sale as the state has it, for the owner's page.
        sale: {
          number: 10,
          phase,
          closedAt: 1_794_100_000n,
          reopenedAt: 0n,
          presaleTotal: 30_000_001n,
          depositors: 2,
        },
      });
      expect(c.blockhashes()).toBe(0);
    }
  });

  test("a retired token: its own status with its pulls, and nothing more is asked (no keys, blockhash or wallet)", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.retiredRecord({ pulls: 3 });
    await c.keys();
    c.wallet(2_000_000n);
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "retired",
      mint,
      pulls: 3,
    });
    expect(c.blockhashes()).toBe(0);
  });

  test("a live token whose launch record can't be read isn't treated as live", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.keys();
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "not-live",
      mint,
      sale: null,
    });
  });

  test("without a registered key there is nothing to approve with", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.dlmmRecord({ pulls: 2 });
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "no-pull-keys",
      mint,
      pool,
      pulls: 2,
      // The claim still names the pool's accounts.
      dlmm: ACCOUNTS,
    });

    // An account with no key in use counts the same.
    await c.keys({ keys: [] });
    expect((await loadPullInput(c.reader, config, owner)).status).toBe(
      "no-pull-keys"
    );
  });
});

describe("readPullKeysState", () => {
  test("reads only the program's own account for this owner", async () => {
    const c = chain();
    await c.keys();
    expect(
      (await readPullKeysState(c.reader, BENCH_PROGRAM_ADDRESS, owner))?.counter
    ).toBe(7n);

    // The same bytes under another program, or naming another owner.
    await c.keys({ programId: stranger });
    expect(
      await readPullKeysState(c.reader, BENCH_PROGRAM_ADDRESS, owner)
    ).toBeNull();
    await c.keys({ of: stranger });
    expect(
      await readPullKeysState(c.reader, BENCH_PROGRAM_ADDRESS, owner)
    ).toBeNull();
  });

  test("an account of another size isn't read", async () => {
    const c = chain();
    const at = await c.keys();
    const found = c.accounts.get(at)!;
    c.accounts.set(at, { ...found, data: found.data.subarray(0, 200) });
    expect(
      await readPullKeysState(c.reader, BENCH_PROGRAM_ADDRESS, owner)
    ).toBeNull();
  });
});

describe("readChainTime", () => {
  test("the Clock sysvar's unix_timestamp: its last 8 bytes, signed", async () => {
    const c = chain();
    expect(await readChainTime(c.reader)).toBe(CHAIN_TIME);
    // Before 1970 too: the program's clock is an i64.
    c.accounts.set(CLOCK, {
      owner: SYSVARS,
      lamports: 1_169_280n,
      data: clockData(-5n),
    });
    expect(await readChainTime(c.reader)).toBe(-5n);
  });

  test("only the Clock itself: missing, under another program, or of another size, it throws", async () => {
    const c = chain();
    const clock = c.accounts.get(CLOCK)!;
    for (const wrong of [
      null,
      { ...clock, owner: SYSTEM },
      { ...clock, data: clock.data.subarray(0, 39) },
      { ...clock, data: Uint8Array.from([...clock.data, 0]) },
    ]) {
      if (wrong) c.accounts.set(CLOCK, wrong);
      else c.accounts.delete(CLOCK);
      expect(readChainTime(c.reader)).rejects.toThrow(
        "The chain's clock can't be read"
      );
    }
  });
});

describe("the browser's reader", () => {
  /** An RPC answering each method with `answers[method]`, and what it was asked; fetch is put back after. */
  async function askingRpc<T>(
    answers: Record<string, unknown>,
    run: () => Promise<T>
  ): Promise<{ result: T; asked: { method: string; params: unknown[] }[] }> {
    const asked: { method: string; params: unknown[] }[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      asked.push(body);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: answers[body.method],
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;
    try {
      return { result: await run(), asked };
    } finally {
      globalThis.fetch = real;
    }
  }

  test("asks the page's RPC at confirmed: an account's owner, lamports and data, and a wallet's rent minimum", async () => {
    const reader = createPullChainReader("http://rpc.test");
    const { result, asked } = await askingRpc(
      {
        getAccountInfo: {
          context: { slot: 1 },
          value: {
            owner: SYSVARS,
            lamports: 1_169_280,
            data: [getBase64Decoder().decode(clockData(CHAIN_TIME)), "base64"],
            executable: false,
            rentEpoch: 0,
            space: 40,
          },
        },
        getMinimumBalanceForRentExemption: 650_240,
      },
      async () => ({
        clock: await reader.account(CLOCK),
        time: await readChainTime(reader),
        minimum: await reader.walletMinimum(),
      })
    );
    expect(result.clock).toEqual({
      owner: SYSVARS,
      lamports: 1_169_280n,
      data: clockData(CHAIN_TIME),
    });
    expect(result.time).toBe(CHAIN_TIME);
    expect(result.minimum).toBe(WALLET_MINIMUM);
    expect(asked.map(({ method, params }) => [method, params])).toEqual([
      [
        "getAccountInfo",
        [CLOCK, { encoding: "base64", commitment: "confirmed" }],
      ],
      [
        "getAccountInfo",
        [CLOCK, { encoding: "base64", commitment: "confirmed" }],
      ],
      ["getMinimumBalanceForRentExemption", [0, { commitment: "confirmed" }]],
    ]);
  });

  test("an account nothing lives at is null: a wallet that never held a lamport", async () => {
    const reader = createPullChainReader("http://rpc.test");
    const { result } = await askingRpc(
      { getAccountInfo: { context: { slot: 1 }, value: null } },
      () => reader.account(owner)
    );
    expect(result).toBeNull();
  });
});
