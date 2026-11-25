import { SECRET_RPC_URL } from "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { decodeDlmmPool } from "../dlmm/accounts";
import {
  readMarketSnapshot,
  type MarketChainDependencies,
} from "./market-chain";
import {
  RECORDED_PULLS,
  recordedBytes,
  writeDlmmLiveToken,
  type DlmmTestToken,
  type DlmmTestTokenFields,
} from "./test-dlmm-market";
import {
  addressOf,
  marketPoolData,
  SOL,
  sqrtPriceWith,
  TEMPLATE,
  trustedWithFor,
  writeLiveToken,
  type MarketTestToken,
} from "./test-market";
import {
  createFakeChain,
  SYSTEM_PROGRAM,
  type FakeChain,
} from "./test-token-chain";

const OTHER_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;

/** The snapshot's dependencies over a fake chain: the lister answers `tokens`. */
function deps(
  chain: FakeChain,
  tokens: readonly Pick<MarketTestToken, "number" | "mint">[]
): MarketChainDependencies {
  return {
    reader: chain.reader,
    listLiveTokens: async () =>
      tokens.map(({ number, mint }) => ({ number, mint })),
  };
}

/**
 * Moments of the record's pools (test-dlmm-market.ts), each with what the
 * real program's pull from there took, which is "trusted with" there: on
 * the floor, where a pull leaves a pool and nothing is taken (pulls[1]);
 * after a buy of 100 SOL (pulls[6]); holding thousands of SOL (pulls[0]).
 */
type RecordedPull = (typeof RECORDED_PULLS)[number];
const ON_THE_FLOOR = RECORDED_PULLS[1];
const AFTER_100_SOL = RECORDED_PULLS[6];
const HOLDS_THOUSANDS = RECORDED_PULLS[0];
/** What the real pull took out of the pool at `state`. */
const tookAt = (state: RecordedPull) => BigInt(state.liquidityLamports);
/** The pool's own count of the fees it has taken in SOL, at `state`. */
const feesTakenAt = (state: RecordedPull) =>
  decodeDlmmPool(recordedBytes(state.pool)).feeGrowthGlobalY;
/**
 * Where a DLMM Pro pool keeps that count, `fee_growth_global_y`, a u128
 * (anchor/idls/dlmm_pro.json; app/lib/dlmm/accounts.ts: decodeDlmmPool).
 */
const FEE_GROWTH_Y_AT = 392;

let tokensWritten = 0;
/**
 * TT `number` on DLMM Pro, its pool as the record kept it at `state`
 * (default: after a buy of 100 SOL), under a mint and a pool no other
 * token of the run has. The snapshot keeps each DLMM Pro token's record for
 * good by its mint (market-chain.ts: keptDlmmRecords), so a token written
 * here is read from the start: its launch record, its DLMM Pro record, then
 * its pool, the pool's two tick arrays and its vault.
 */
async function writeToken(
  chain: FakeChain,
  fields: Omit<DlmmTestTokenFields, "state" | "as"> & { state?: RecordedPull }
): Promise<DlmmTestToken> {
  const id = ++tokensWritten;
  const state = fields.state ?? AFTER_100_SOL;
  return writeDlmmLiveToken(chain, {
    vaultTokens: BigInt(state.vaultTokens),
    ...fields,
    state,
    as: { mint: addressOf(0x81, id), pool: addressOf(0x82, id) },
  });
}

describe("readMarketSnapshot", () => {
  test("every live token's numbers, by number", async () => {
    const chain = createFakeChain();
    // Launched, and on its floor, the token's starting price, where a pull
    // leaves a pool.
    const fresh = await writeToken(chain, { number: 31, state: ON_THE_FLOOR });
    // After a buy of 100 SOL.
    const trusted = await writeToken(chain, {
      number: 7,
      state: AFTER_100_SOL,
    });
    // Pulled twice, and bought up to thousands of SOL since. No restart is
    // ever owed on DLMM Pro: it is trusted with what its next pull would
    // take, as any token is.
    const pulled = await writeToken(chain, {
      number: 12,
      state: HOLDS_THOUSANDS,
      pulls: 2,
      lastPullAt: 1_762_810_830n,
      launchedAt: 1_762_700_000n,
    });

    const snapshot = await readMarketSnapshot(
      deps(chain, [fresh, trusted, pulled])
    );
    expect(snapshot).toEqual({
      tokens: [
        {
          number: 7,
          mint: trusted.mint,
          pool: trusted.pool,
          sqrtPrice: BigInt(AFTER_100_SOL.before.sqrtPrice),
          feesTaken: feesTakenAt(AFTER_100_SOL),
          // The pool's sqrt price, 2,539,147,242,285,326,632 in Q64.64,
          // squared, for 21,000,000 tokens.
          marketCapLamports: 397_883_217_703n,
          // What the real program's pull from that pool took.
          trustedWithLamports: tookAt(AFTER_100_SOL),
          launchedAt: 1_800_000_600,
          presaleTokens: 204_796_933_639n,
          unpaidTickets: 0,
          pulls: 0,
          lastPullAt: null,
          restartPending: false,
          atMinimum: false,
        },
        {
          number: 12,
          mint: pulled.mint,
          pool: pulled.pool,
          sqrtPrice: BigInt(HOLDS_THOUSANDS.before.sqrtPrice),
          feesTaken: feesTakenAt(HOLDS_THOUSANDS),
          marketCapLamports: 234_503_756_757n,
          trustedWithLamports: tookAt(HOLDS_THOUSANDS),
          launchedAt: 1_762_700_000,
          presaleTokens: 204_796_933_639n,
          unpaidTickets: 0,
          pulls: 2,
          lastPullAt: 1_762_810_830,
          restartPending: false,
          atMinimum: false,
        },
        {
          number: 31,
          mint: fresh.mint,
          pool: fresh.pool,
          sqrtPrice: BigInt(ON_THE_FLOOR.before.sqrtPrice),
          feesTaken: feesTakenAt(ON_THE_FLOOR),
          // The floor DLMM Pro's price grid puts nearest the template's
          // 100 SOL.
          marketCapLamports: 100_017_488_818n,
          trustedWithLamports: 0n,
          launchedAt: 1_800_000_600,
          presaleTokens: 204_796_933_639n,
          unpaidTickets: 0,
          pulls: 0,
          lastPullAt: null,
          restartPending: false,
          atMinimum: true,
        },
      ],
      leftOut: 0,
    });
    expect([
      tookAt(AFTER_100_SOL),
      tookAt(HOLDS_THOUSANDS),
      tookAt(ON_THE_FLOOR),
    ]).toEqual([98_499_996_249n, 53_131_052_542n, 0n]);
  });

  test("the launch records in one request, then each pool with its position and vault in one request: one moment of the chain", async () => {
    const chain = createFakeChain();
    const tokens = [
      await writeLiveToken(chain, { number: 3, sol: SOL }),
      await writeLiveToken(chain, { number: 1 }),
      await writeLiveToken(chain, { number: 2, sol: 5n * SOL }),
    ];
    await readMarketSnapshot(deps(chain, tokens));
    expect(chain.requests).toEqual([
      tokens.map((token) => token.launchRecord),
      tokens.flatMap((token) => [token.pool, token.position, token.vault]),
    ]);
    // And nothing one by one, which a node could answer from another slot.
    expect(chain.reads).toEqual(chain.requests.flat());
  });

  test("the launch records in one request, the DLMM Pro records in the next, then each pool with its tick arrays and vault in one request: one moment of the chain", async () => {
    const chain = createFakeChain();
    const tokens = [
      await writeToken(chain, { number: 3, state: AFTER_100_SOL }),
      await writeToken(chain, { number: 1, state: ON_THE_FLOOR }),
      await writeToken(chain, { number: 2, state: HOLDS_THOUSANDS }),
    ];
    const snapshot = await readMarketSnapshot(deps(chain, tokens));
    expect(snapshot.tokens.map(({ number }) => number)).toEqual([1, 2, 3]);
    // A token's pool, the pool's two tick arrays as its DLMM Pro record
    // names them, and its vault, together: the program's position isn't
    // read, its range's liquidity is the pool's.
    const accounts = tokens.flatMap((token) => [
      token.pool,
      token.tickArrayLower,
      token.tickArrayUpper,
      token.vault,
    ]);
    expect(chain.requests).toEqual([
      tokens.map((token) => token.launchRecord),
      tokens.map((token) => token.dlmmRecord),
      accounts,
    ]);
    // And nothing one by one, which a node could answer from another slot.
    expect(chain.reads).toEqual(chain.requests.flat());

    // The next snapshot: the DLMM Pro records are kept, and only the launch
    // records and the tokens' accounts are read again.
    chain.requests.length = 0;
    expect(await readMarketSnapshot(deps(chain, tokens))).toEqual(snapshot);
    expect(chain.requests).toEqual([
      tokens.map((token) => token.launchRecord),
      accounts,
    ]);
  });

  test("why one request: a position read after a pull, with the pool as it was before it, would show SOL that is gone", async () => {
    // A pull paid the owner the 10 SOL in the position and restarted it with
    // the unsold tokens, half the launch liquidity here. What the arithmetic
    // makes of the pool before that pull (its liquidity still the launch's)
    // and the position after it: one request can't produce that pair; two
    // could.
    const chain = createFakeChain();
    const token = await writeLiveToken(chain, {
      number: 5,
      sol: 10n * SOL,
      pulls: 1,
      lastPullAt: 1_762_810_830n,
      unlocked: TEMPLATE.launchLiquidity / 2n - TEMPLATE.anchorLiquidity,
      poolLiquidity: TEMPLATE.launchLiquidity,
    });
    const [torn] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    // Nearly all of the 10 SOL that are gone: the half the position no
    // longer has looks like someone else's liquidity the drop would take.
    expect(torn.trustedWithLamports > 9n * SOL).toBe(true);

    // The same position with the pool of its own moment: at the minimum
    // again, and the owner is trusted with nothing.
    chain.set({
      ...chain.accounts.get(token.pool)!,
      data: marketPoolData({
        mint: token.mint,
        sqrtPrice: TEMPLATE.sqrtMinPrice,
      }),
    });
    const [whole] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(whole.trustedWithLamports).toBe(0n);
    expect(whole.atMinimum).toBe(true);
  });

  test("the fees a pool has taken are its own count of them, whole", async () => {
    const chain = createFakeChain();
    const token = await writeLiveToken(chain, { number: 5, sol: 10n * SOL });
    // A count that fills more than half of its 256 bits.
    const feesTaken = (0xabcdn << 200n) | (7n << 128n) | 12_345n;
    chain.set({
      ...chain.accounts.get(token.pool)!,
      data: marketPoolData({
        mint: token.mint,
        sqrtPrice: sqrtPriceWith(10n * SOL),
        feesTaken,
      }),
    });
    const [read] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(read.feesTaken).toBe(feesTaken);
    // The same pool a trade later: the count has grown, the price hasn't moved.
    chain.set({
      ...chain.accounts.get(token.pool)!,
      data: marketPoolData({
        mint: token.mint,
        sqrtPrice: sqrtPriceWith(10n * SOL),
        feesTaken: feesTaken + 1n,
      }),
    });
    const [later] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(later.feesTaken).toBe(feesTaken + 1n);
    expect(later.sqrtPrice).toBe(read.sqrtPrice);
  });

  test("a DLMM Pro pool's count of the fees it has taken is its own, whole", async () => {
    const chain = createFakeChain();
    const token = await writeToken(chain, { number: 5 });
    /** The token's pool with `count` as its fee count. */
    const counting = (count: bigint) => {
      const pool = chain.accounts.get(token.pool)!;
      const data = Uint8Array.from(pool.data);
      new DataView(data.buffer).setBigUint64(
        FEE_GROWTH_Y_AT,
        BigInt.asUintN(64, count),
        true
      );
      new DataView(data.buffer).setBigUint64(
        FEE_GROWTH_Y_AT + 8,
        count >> 64n,
        true
      );
      chain.set({ ...pool, data });
    };
    // The recorded pool's own count, as the snapshot reads it.
    const [recorded] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(recorded.feesTaken).toBe(feesTakenAt(AFTER_100_SOL));
    expect(recorded.feesTaken > 0n).toBe(true);
    // A count that fills more than half of its 128 bits.
    const feesTaken = (0xabcdn << 100n) | (7n << 64n) | 12_345n;
    counting(feesTaken);
    const [read] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(read.feesTaken).toBe(feesTaken);
    // The same pool a trade later: the count has grown, the price hasn't moved.
    counting(feesTaken + 1n);
    const [later] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(later.feesTaken).toBe(feesTaken + 1n);
    expect(later.sqrtPrice).toBe(read.sqrtPrice);
    expect(later.trustedWithLamports).toBe(read.trustedWithLamports);
  });

  test("at most 100 addresses a request, and a token's pool, position and vault never apart", async () => {
    const chain = createFakeChain();
    const tokens: MarketTestToken[] = [];
    for (let number = 1; number <= 230; number++)
      tokens.push(await writeLiveToken(chain, { number, sol: SOL }));
    // Listed in no particular order.
    const listed = [...tokens].reverse();

    const snapshot = await readMarketSnapshot(deps(chain, listed));
    expect(snapshot.leftOut).toBe(0);
    expect(snapshot.tokens.map((token) => token.number)).toEqual(
      tokens.map((token) => token.number)
    );
    expect(snapshot.tokens.every((token) => token.pulls === 0)).toBe(true);

    expect(chain.requests.map((request) => request.length)).toEqual([
      // The launch records.
      100, 100, 30,
      // The pools, positions and vaults: 33 tokens a request.
      99, 99, 99, 99, 99, 99, 96,
    ]);
    // Every record once, in the order listed.
    expect(chain.requests.slice(0, 3).flat()).toEqual(
      listed.map((token) => token.launchRecord)
    );
    // Every pool followed by its own position and vault.
    expect(chain.requests.slice(3).flat()).toEqual(
      listed.flatMap((token) => [token.pool, token.position, token.vault])
    );
    for (const token of tokens) {
      const together = chain.requests.filter(
        (request) =>
          request.includes(token.pool) ||
          request.includes(token.position) ||
          request.includes(token.vault)
      );
      expect(together).toHaveLength(1);
      expect(together[0]).toContain(token.pool);
      expect(together[0]).toContain(token.position);
      expect(together[0]).toContain(token.vault);
    }
  });

  test("at most 100 addresses a request, and a token's pool, tick arrays and vault never apart", async () => {
    const chain = createFakeChain();
    const tokens: DlmmTestToken[] = [];
    for (let number = 1; number <= 230; number++)
      tokens.push(await writeToken(chain, { number }));
    // Listed in no particular order.
    const listed = [...tokens].reverse();

    const snapshot = await readMarketSnapshot(deps(chain, listed));
    expect(snapshot.leftOut).toBe(0);
    expect(snapshot.tokens.map((token) => token.number)).toEqual(
      tokens.map((token) => token.number)
    );
    expect(snapshot.tokens.every((token) => token.pulls === 0)).toBe(true);

    expect(chain.requests.map((request) => request.length)).toEqual([
      // The launch records.
      100, 100, 30,
      // The DLMM Pro records.
      100, 100, 30,
      // The pools, their tick arrays and the vaults: 25 tokens a request.
      100, 100, 100, 100, 100, 100, 100, 100, 100, 20,
    ]);
    // Every record once, in the order listed.
    expect(chain.requests.slice(0, 3).flat()).toEqual(
      listed.map((token) => token.launchRecord)
    );
    expect(chain.requests.slice(3, 6).flat()).toEqual(
      listed.map((token) => token.dlmmRecord)
    );
    // Every pool followed by its own tick arrays and vault.
    const own = (token: DlmmTestToken) => [
      token.pool,
      token.tickArrayLower,
      token.tickArrayUpper,
      token.vault,
    ];
    expect(chain.requests.slice(6).flat()).toEqual(listed.flatMap(own));
    for (const token of tokens) {
      const together = chain.requests.filter((request) =>
        own(token).some((account) => request.includes(account))
      );
      expect(together).toHaveLength(1);
      for (const account of own(token)) expect(together[0]).toContain(account);
    }
  });

  test("no live token: an empty snapshot, and the chain isn't asked", async () => {
    const chain = createFakeChain();
    expect(await readMarketSnapshot(deps(chain, []))).toEqual({
      tokens: [],
      leftOut: 0,
    });
    expect(chain.requests).toEqual([]);
  });

  test("a token whose accounts can't be read or decoded is left out and counted, never guessed", async () => {
    type Break = (chain: FakeChain, token: DlmmTestToken) => void;
    const account = (chain: FakeChain, address: Address) =>
      chain.accounts.get(address)!;
    /** `at`'s account with 32 bytes at `offset` taken from another address. */
    const rewritten = (chain: FakeChain, at: Address, offset: number) => {
      const data = Uint8Array.from(account(chain, at).data);
      data.set(new Uint8Array(32).fill(9), offset);
      chain.set({ ...account(chain, at), data });
    };
    const breaks: Record<string, Break> = {
      "no launch record": (chain, token) =>
        chain.accounts.delete(token.launchRecord),
      "lamports someone sent to the record's address": (chain, token) =>
        chain.set({
          ...account(chain, token.launchRecord),
          owner: SYSTEM_PROGRAM,
          data: new Uint8Array(),
        }),
      "a record another program owns": (chain, token) =>
        chain.set({
          ...account(chain, token.launchRecord),
          owner: OTHER_PROGRAM,
        }),
      "a record of another size": (chain, token) => {
        const record = account(chain, token.launchRecord);
        chain.set({ ...record, data: record.data.subarray(0, 190) });
      },
      "a record with another discriminator": (chain, token) => {
        const record = account(chain, token.launchRecord);
        chain.set({
          ...record,
          data: Uint8Array.from(record.data, (byte, i) => (i ? byte : ~byte)),
        });
      },
      "a record of another mint": (chain, token) => {
        // Another token's record, at this token's address.
        const record = account(chain, token.launchRecord);
        const data = Uint8Array.from(record.data);
        data[8] ^= 1;
        chain.set({ ...record, data });
      },
      "no pool": (chain, token) => chain.accounts.delete(token.pool),
      "a pool DLMM Pro doesn't own": (chain, token) =>
        chain.set({ ...account(chain, token.pool), owner: OTHER_PROGRAM }),
      "a pool of another size": (chain, token) => {
        const pool = account(chain, token.pool);
        chain.set({ ...pool, data: pool.data.subarray(0, 600) });
      },
      "a tick array where the pool should be": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          data: account(chain, token.tickArrayLower).data,
        }),
      // Token X, then token Y.
      "a pool of another token": (chain, token) =>
        rewritten(chain, token.pool, 8),
      "a pool that isn't paired with SOL": (chain, token) =>
        rewritten(chain, token.pool, 40),
      "no tick array of the floor": (chain, token) =>
        chain.accounts.delete(token.tickArrayLower),
      "a tick array of another pool": (chain, token) =>
        rewritten(chain, token.tickArrayUpper, 8),
      "no vault": (chain, token) => chain.accounts.delete(token.vault),
      "a vault SPL Token doesn't own": (chain, token) =>
        chain.set({ ...account(chain, token.vault), owner: SYSTEM_PROGRAM }),
      "a vault of another size": (chain, token) => {
        const vault = account(chain, token.vault);
        chain.set({ ...vault, data: vault.data.subarray(0, 100) });
      },
      "a vault of another mint": (chain, token) => {
        const vault = account(chain, token.vault);
        const data = Uint8Array.from(vault.data);
        data[0] ^= 1;
        chain.set({ ...vault, data });
      },
    };
    for (const [what, damage] of Object.entries(breaks)) {
      const chain = createFakeChain();
      const good = await writeToken(chain, { number: 1 });
      const broken = await writeToken(chain, { number: 2 });
      const alsoGood = await writeToken(chain, {
        number: 3,
        state: ON_THE_FLOOR,
      });
      damage(chain, broken);
      const snapshot = await readMarketSnapshot(
        deps(chain, [good, broken, alsoGood])
      );
      // The others are there as ever.
      expect([what, snapshot.tokens.map((token) => token.number)]).toEqual([
        what,
        [1, 3],
      ]);
      expect([what, snapshot.leftOut]).toEqual([what, 1]);
      expect(snapshot.tokens[0].trustedWithLamports).toBe(
        tookAt(AFTER_100_SOL)
      );
    }
  });

  test("a token that is listed before its launch record shows is in the next snapshot", async () => {
    const chain = createFakeChain();
    const token = await writeToken(chain, { number: 4 });
    const record = chain.accounts.get(token.launchRecord)!;
    chain.accounts.delete(token.launchRecord);
    expect(await readMarketSnapshot(deps(chain, [token]))).toEqual({
      tokens: [],
      leftOut: 1,
    });
    // A token without a record costs one request, not two.
    expect(chain.requests).toEqual([[token.launchRecord]]);

    chain.set(record);
    const next = await readMarketSnapshot(deps(chain, [token]));
    expect(next.leftOut).toBe(0);
    expect(next.tokens.map(({ number }) => number)).toEqual([4]);
  });

  test("another program's tokens only when asked for that program", async () => {
    const chain = createFakeChain();
    const token = await writeToken(chain, {
      number: 8,
      programAddress: OTHER_PROGRAM,
    });
    expect(await readMarketSnapshot(deps(chain, [token]))).toEqual({
      tokens: [],
      leftOut: 1,
    });
    const asked = await readMarketSnapshot({
      ...deps(chain, [token]),
      programAddress: OTHER_PROGRAM,
    });
    expect(asked.tokens.map(({ number }) => number)).toEqual([8]);
    expect(asked.leftOut).toBe(0);
  });

  test("a chain that can't be read, or tokens that can't be listed: it rejects rather than come back short", async () => {
    const chain = createFakeChain();
    const tokens = [
      await writeToken(chain, { number: 1 }),
      await writeToken(chain, { number: 2 }),
    ];
    chain.failReads = true;
    await expect(readMarketSnapshot(deps(chain, tokens))).rejects.toThrow();

    // The launch records can be read, what follows them can't.
    chain.failReads = false;
    let requests = 0;
    const failing: MarketChainDependencies = {
      ...deps(chain, tokens),
      reader: {
        getAccounts: async (addresses) => {
          requests += 1;
          if (requests === 2)
            throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
          return chain.reader.getAccounts(addresses);
        },
      },
    };
    await expect(readMarketSnapshot(failing)).rejects.toThrow();
    expect(requests).toBe(2);

    await expect(
      readMarketSnapshot({
        reader: chain.reader,
        listLiveTokens: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      })
    ).rejects.toThrow();
  });

  test("an answer that doesn't line up with the question is no answer", async () => {
    const chain = createFakeChain();
    const tokens = [
      await writeToken(chain, { number: 1 }),
      await writeToken(chain, { number: 2 }),
    ];
    const short: MarketChainDependencies = {
      ...deps(chain, tokens),
      reader: {
        getAccounts: async (addresses) =>
          (await chain.reader.getAccounts(addresses)).slice(1),
      },
    };
    const error = await readMarketSnapshot(short).catch(
      (thrown: Error) => thrown
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      "The accounts read don't match the ones asked for"
    );
  });

  test("the position's own liquidity counts, whatever the launch gave it; the market cap follows the price alone", async () => {
    const chain = createFakeChain();
    // Restarted after a pull with a quarter of the launch liquidity.
    const quarter = TEMPLATE.launchLiquidity / 4n;
    const token = await writeLiveToken(chain, {
      number: 9,
      sol: 10n * SOL,
      pulls: 1,
      lastPullAt: 1_762_810_830n,
      unlocked: quarter - TEMPLATE.anchorLiquidity,
    });
    const [market] = (await readMarketSnapshot(deps(chain, [token]))).tokens;
    expect(market.trustedWithLamports).toBe(
      trustedWithFor({
        sol: 10n * SOL,
        unlocked: quarter - TEMPLATE.anchorLiquidity,
      })
    );
    // The position's 2.5 SOL, less the drop's fee on the anchor's.
    const whole =
      (quarter * (sqrtPriceWith(10n * SOL) - TEMPLATE.sqrtMinPrice)) >> 128n;
    expect(whole).toBe((10n * SOL) / 4n);
    expect(
      market.trustedWithLamports < whole &&
        whole - market.trustedWithLamports < 20_000n
    ).toBe(true);
    expect(market.marketCapLamports).toBe(72n * SOL - 1n);
    expect(market.lastPullAt).toBe(1_762_810_830);
  });

  test("a snapshot names the token and its pool, and no owner, wallet or member", async () => {
    const chain = createFakeChain();
    const token = await writeToken(chain, { number: 6 });
    // The listing names each token's owner (launch-chain.ts), and the
    // directory of owners is given that list (token-directory.ts). The
    // snapshot, which the market routes answer from, takes none of it.
    const owner = addressOf(5, 6);
    const listed = [{ number: token.number, mint: token.mint, owner }];
    const [market] = (
      await readMarketSnapshot({
        reader: chain.reader,
        listLiveTokens: async () => listed,
      })
    ).tokens;
    expect(Object.values(market)).not.toContain(owner);
    expect(Object.keys(market).sort()).toEqual([
      "atMinimum",
      "feesTaken",
      "lastPullAt",
      "launchedAt",
      "marketCapLamports",
      "mint",
      "number",
      "pool",
      "presaleTokens",
      "pulls",
      "restartPending",
      "sqrtPrice",
      "trustedWithLamports",
      "unpaidTickets",
    ]);
    // The program's own accounts behind the numbers aren't part of them.
    for (const behind of [
      token.position,
      token.launchRecord,
      token.dlmmRecord,
      token.tickArrayLower,
      token.tickArrayUpper,
      token.vault,
    ])
      expect(Object.values(market)).not.toContain(behind);
  });
});
