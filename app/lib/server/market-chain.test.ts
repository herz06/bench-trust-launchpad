import { SECRET_RPC_URL } from "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { positionData } from "../claim-fees/test-accounts";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import {
  readMarketSnapshot,
  type MarketChainDependencies,
} from "./market-chain";
import {
  addressOf,
  M0,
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

describe("readMarketSnapshot", () => {
  test("every live token's numbers, by number", async () => {
    const chain = createFakeChain();
    // Launched and never bought: at the starting price.
    const fresh = await writeLiveToken(chain, { number: 31 });
    // 10 SOL in the owner's position.
    const trusted = await writeLiveToken(chain, { number: 7, sol: 10n * SOL });
    // Pulled twice; the last pull's restart is still owed, so the position
    // holds its anchor slice alone, and a buyer has put in 2 SOL since.
    const pulled = await writeLiveToken(chain, {
      number: 12,
      sol: 2n * SOL,
      pulls: 2,
      lastPullAt: 1_762_810_830n,
      restartPending: true,
      launchedAt: 1_762_700_000n,
      unlocked: 0n,
    });

    const snapshot = await readMarketSnapshot(
      deps(chain, [fresh, trusted, pulled])
    );
    const tenSol = trustedWithFor({ sol: 10n * SOL });
    expect(tenSol < 10n * SOL && tenSol > 10n * SOL - SOL / 10_000n).toBe(true);
    expect(snapshot).toEqual({
      tokens: [
        {
          number: 7,
          mint: trusted.mint,
          pool: trusted.pool,
          sqrtPrice: sqrtPriceWith(10n * SOL),
          feesTaken: 0n,
          // M0 * (1 + S / M0)^2 = 50 * 1.2^2 = 72 SOL, to the lamport.
          marketCapLamports: 72n * SOL - 1n,
          // What a pull would take: the position's 10 SOL, less the fee its
          // price drop pays on the anchor's SOL (numbers.ts).
          trustedWithLamports: trustedWithFor({ sol: 10n * SOL }),
          launchedAt: 1_800_000_600,
          presaleTokens: 796_036_174_716n,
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
          sqrtPrice: sqrtPriceWith(2n * SOL),
          feesTaken: 0n,
          marketCapLamports: 54_079_999_999n,
          // The program refuses a pull while its restart is owed.
          trustedWithLamports: 0n,
          launchedAt: 1_762_700_000,
          presaleTokens: 796_036_174_716n,
          unpaidTickets: 0,
          pulls: 2,
          lastPullAt: 1_762_810_830,
          restartPending: true,
          atMinimum: false,
        },
        {
          number: 31,
          mint: fresh.mint,
          pool: fresh.pool,
          sqrtPrice: TEMPLATE.sqrtMinPrice,
          feesTaken: 0n,
          // The template's 50 SOL, to the lamport the square root rounds off.
          marketCapLamports: M0 - 1n,
          trustedWithLamports: 0n,
          launchedAt: 1_800_000_600,
          presaleTokens: 796_036_174_716n,
          unpaidTickets: 0,
          pulls: 0,
          lastPullAt: null,
          restartPending: false,
          atMinimum: true,
        },
      ],
      leftOut: 0,
    });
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

  test("no live token: an empty snapshot, and the chain isn't asked", async () => {
    const chain = createFakeChain();
    expect(await readMarketSnapshot(deps(chain, []))).toEqual({
      tokens: [],
      leftOut: 0,
    });
    expect(chain.requests).toEqual([]);
  });

  test("a token whose accounts can't be read or decoded is left out and counted, never guessed", async () => {
    type Break = (chain: FakeChain, token: MarketTestToken) => void;
    const account = (chain: FakeChain, address: Address) =>
      chain.accounts.get(address)!;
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
      "a pool DAMM v2 doesn't own": (chain, token) =>
        chain.set({ ...account(chain, token.pool), owner: OTHER_PROGRAM }),
      "a pool of another size": (chain, token) => {
        const pool = account(chain, token.pool);
        chain.set({ ...pool, data: pool.data.subarray(0, 1111) });
      },
      "a position where the pool should be": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          data: account(chain, token.position).data,
        }),
      "a pool of another token": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          data: marketPoolData({
            mint: addressOf(9, 9),
            sqrtPrice: sqrtPriceWith(SOL),
          }),
        }),
      "a pool that isn't paired with SOL": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          data: marketPoolData({
            mint: token.mint,
            quote: addressOf(9, 8),
            sqrtPrice: sqrtPriceWith(SOL),
          }),
        }),
      "a pool with the pair the other way round": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          data: marketPoolData({
            mint: WSOL_MINT_ADDRESS,
            quote: token.mint,
            sqrtPrice: sqrtPriceWith(SOL),
          }),
        }),
      "a price below the pool's minimum": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          data: marketPoolData({
            mint: token.mint,
            sqrtPrice: TEMPLATE.sqrtMinPrice - 1n,
          }),
        }),
      "no position": (chain, token) => chain.accounts.delete(token.position),
      "a position DAMM v2 doesn't own": (chain, token) =>
        chain.set({
          ...account(chain, token.position),
          owner: SYSTEM_PROGRAM,
        }),
      "a position of another size": (chain, token) => {
        const position = account(chain, token.position);
        chain.set({ ...position, data: position.data.subarray(0, 407) });
      },
      "a pool where the position should be": (chain, token) =>
        chain.set({
          ...account(chain, token.position),
          data: account(chain, token.pool).data,
        }),
      "a position in another pool": (chain, token) =>
        chain.set({
          ...account(chain, token.position),
          data: positionData({
            pool: addressOf(9, 7),
            unlocked: TEMPLATE.launchLiquidity,
          }),
        }),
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
      const good = await writeLiveToken(chain, { number: 1, sol: SOL });
      const broken = await writeLiveToken(chain, { number: 2, sol: SOL });
      const alsoGood = await writeLiveToken(chain, { number: 3 });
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
        trustedWithFor({ sol: SOL })
      );
    }
  });

  test("a token that is listed before its launch record shows is in the next snapshot", async () => {
    const chain = createFakeChain();
    const token = await writeLiveToken(chain, { number: 4, sol: SOL });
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
    const token = await writeLiveToken(chain, {
      number: 8,
      sol: SOL,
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
      await writeLiveToken(chain, { number: 1 }),
      await writeLiveToken(chain, { number: 2 }),
    ];
    chain.failReads = true;
    await expect(readMarketSnapshot(deps(chain, tokens))).rejects.toThrow();

    // The records can be read, the pools and positions can't.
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
      await writeLiveToken(chain, { number: 1 }),
      await writeLiveToken(chain, { number: 2 }),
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
    const token = await writeLiveToken(chain, { number: 6, sol: SOL });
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
    expect(Object.values(market)).not.toContain(token.position);
    expect(Object.values(market)).not.toContain(token.launchRecord);
  });
});
