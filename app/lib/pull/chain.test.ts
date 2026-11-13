/**
 * What a page loads so a pull is ready: the owner's live token, its pool from
 * the launch record, the registered pull keys with their counter, and a
 * blockhash; and what it says when the owner can't pull. Against accounts
 * encoded as the program writes them, in a fake reader:
 *   bun test app/lib/pull
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Blockhash,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findPullKeysPda,
  findTokenStatePda,
  getLaunchRecordEncoder,
  getPullKeysEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import { createSoftwarePasskeyFromSeed } from "../pull-keys/software-passkey.dev";
import {
  loadPullInput,
  readPullKeysState,
  type PullChainReader,
} from "./chain";
import type { PullPageConfig } from "./client";

const ORIGIN = "http://localhost:3002";
const owner = address("7Yz5mVEGoR9YEnmQTMPZPqQ6Xc7pLRLqqSJbKqz9T6nV");
const stranger = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
/** TT 10 on devnet and its pool through Bench's devnet config. */
const mint: Address = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const pool: Address = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");
const position = address("So11111111111111111111111111111111111111112");
const BLOCKHASH = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" as Blockhash;
const NO_KEY = new Uint8Array(33);

const config: PullPageConfig = {
  programId: BENCH_PROGRAM_ADDRESS,
  benchPayer: stranger,
  rpId: "localhost",
  origin: ORIGIN,
  tip: null,
};
const first = await createSoftwarePasskeyFromSeed(ORIGIN, "the owner");
const second = await createSoftwarePasskeyFromSeed(ORIGIN, "a second");

/** A chain of accounts the program wrote, and how often the blockhash was asked for. */
function chain() {
  const accounts = new Map<Address, { owner: Address; data: Uint8Array }>();
  let blockhashes = 0;
  const reader: PullChainReader = {
    account: async (at) => accounts.get(at) ?? null,
    latestBlockhash: async () => {
      blockhashes += 1;
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_000n };
    },
  };
  const write = (
    at: Address,
    data: Uint8Array,
    programId: Address = BENCH_PROGRAM_ADDRESS
  ) => accounts.set(at, { owner: programId, data });

  return {
    reader,
    accounts,
    blockhashes: () => blockhashes,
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
    async record(fields: { restartPending?: boolean; pulls?: number } = {}) {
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
            restartPending: fields.restartPending ?? false,
            pulls: fields.pulls ?? 0,
            lastPullAt: 0n,
            reserved: new Uint8Array(51),
          })
        )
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
  };
}

describe("loadPullInput", () => {
  test("a live token with pull keys is ready: the pool from the launch record, the keys in use, their counter and a blockhash", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.record({ pulls: 2 });
    await c.keys({ counter: 9n });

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
      },
    });
    expect(c.blockhashes()).toBe(1);
  });

  test("a pending recovery comes along, so the page knows which key can approve", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.record();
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

  test("while a restart is owed no pull is offered", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.record({ restartPending: true, pulls: 1 });
    await c.keys();
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "restart-pending",
      mint,
      pool,
      pulls: 1,
    });
    expect(c.blockhashes()).toBe(0);
  });

  test("without a registered key there is nothing to approve with", async () => {
    const c = chain();
    await c.token(SalePhase.Live);
    await c.record({ pulls: 2 });
    expect(await loadPullInput(c.reader, config, owner)).toEqual({
      status: "no-pull-keys",
      mint,
      pool,
      pulls: 2,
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
