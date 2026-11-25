import { SECRET_RPC_URL } from "./test-env";
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  getDlmmPoolDecoder,
  getDlmmPoolEncoder,
  getLaunchRecordDecoder,
  getLaunchRecordEncoder,
} from "../../generated/bench";
import {
  DLMM_POOL_HEADER_SIZE,
  decodeDlmmPool,
  decodeDlmmTickArray,
} from "../dlmm/accounts";
import { findDlmmPoolRecordAddress } from "../dlmm/bench-addresses";
import { benchPoolOf, dlmmPoolOpened, dlmmPoolPaused } from "../dlmm/pool";
import { tickArraysInBitmap } from "../dlmm/ticks";
import { tokenMarketCapLamports } from "../market/numbers";
import {
  readMarketSnapshot,
  type MarketChainDependencies,
  type TokenMarket,
} from "./market-chain";
import {
  RECORDED_CLAIMS,
  RECORDED_LAUNCHES,
  RECORDED_PULLS,
  RECORDED_TEMPLATE,
  RECORDED_TRADES,
  recordedBytes,
  recordedToken,
  writeDlmmLiveToken,
  type DlmmTestToken,
  type DlmmTestTokenFields,
  type RecordedStanding,
  type RecordedState,
} from "./test-dlmm-market";
import {
  addressOf,
  SOL,
  writeLiveToken,
  type MarketTestToken,
} from "./test-market";
import {
  createFakeChain,
  SYSTEM_PROGRAM,
  type FakeChain,
} from "./test-token-chain";
import type { ChainAccount } from "./token-chain";

/**
 * The market's snapshot (market-chain.ts) for tokens on Meteora DLMM Pro,
 * held against what the real DLMM Pro did. Every pool here is written from
 * the bytes Bench's program recorded against mainnet's DLMM Pro build
 * (test-dlmm-market.ts): the snapshot's price is where DLMM Pro left the
 * pool, its "trusted with" what the real pulls took, its "nobody can sell"
 * where DLMM Pro refused sales, and its fee count moves as DLMM Pro's did.
 *
 * The snapshot keeps each DLMM Pro token's record for good, by program and
 * mint (market-chain.ts: keptDlmmRecords), and the record has 13 tokens,
 * which these tests write again and again. So every chain here gets a
 * program address of its own (`freshProgram`): nothing one test read is
 * kept for another.
 */

const OTHER_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;

let programs = 0;
/** A program address no chain of this file has had before. */
const freshProgram = (): Address => addressOf(0xb0, ++programs);

/** The snapshot's dependencies over a fake chain: the lister answers `tokens`. */
function deps(
  chain: FakeChain,
  tokens: readonly { number: number; mint: Address }[],
  programAddress: Address
): MarketChainDependencies {
  return {
    reader: chain.reader,
    listLiveTokens: async () =>
      tokens.map(({ number, mint }) => ({ number, mint })),
    programAddress,
  };
}

/** One DLMM Pro token written with `fields` on a chain of its own, and its snapshot. */
async function snapshotOf(fields: Omit<DlmmTestTokenFields, "programAddress">) {
  const chain = createFakeChain();
  const programAddress = freshProgram();
  const token = await writeDlmmLiveToken(chain, { ...fields, programAddress });
  const snapshot = await readMarketSnapshot(
    deps(chain, [token], programAddress)
  );
  return { chain, token, snapshot, programAddress };
}

/** The one token of a snapshot of one token, which must be shown. */
async function marketOf(
  fields: Omit<DlmmTestTokenFields, "programAddress">
): Promise<TokenMarket> {
  const { snapshot } = await snapshotOf(fields);
  if (snapshot.leftOut !== 0 || snapshot.tokens.length !== 1)
    throw new Error("The token was left out");
  return snapshot.tokens[0];
}

/** Every moment the record kept of a pool, with where the pool stood then. */
const MOMENTS: {
  at: string;
  state: RecordedState;
  standing: RecordedStanding;
}[] = [
  ...RECORDED_LAUNCHES.map((launch, i) => ({
    at: `launches[${i}]: right after a sale of ${launch.presaleLamports}`,
    state: launch,
    standing: launch.after,
  })),
  ...RECORDED_TRADES.map((trade, i) => ({
    at: `trades[${i}] ${trade.token}: ${trade.note}`,
    state: trade,
    standing: trade.before,
  })),
  ...RECORDED_CLAIMS.map((claim, i) => ({
    at: `claims[${i}] ${claim.token}: ${claim.note}`,
    state: claim,
    standing: claim.before,
  })),
  ...RECORDED_PULLS.map((pull, i) => ({
    at: `pulls[${i}] ${pull.token}: ${pull.note}`,
    state: pull,
    standing: pull.before,
  })),
];

/**
 * Where a pool keeps DLMM Pro's mark that the access rule's target was
 * reached: the first byte of the second activation slot's own bytes, after
 * the header (app/lib/dlmm/accounts.ts: decodeActivation; pool.test.ts).
 */
const OPENED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;
/** Where a pool keeps its status bits (`pool_status`); bit 0 switches swaps off. */
const POOL_STATUS_AT = 566;
/** Where a pool's tick array bitmap begins: 16 u64, the lowest bits first; bit `index + 512` for tick array `index`. */
const BITMAP_AT = 408;

/** Makes the launch record at `at` name the AMM `amm`: 0 DAMM v2, 1 DLMM Pro, others none this app knows. */
function nameAmm(chain: FakeChain, at: Address, amm: number) {
  const account = chain.accounts.get(at)!;
  const record = getLaunchRecordDecoder().decode(account.data);
  chain.set({
    ...account,
    data: Uint8Array.from(getLaunchRecordEncoder().encode({ ...record, amm })),
  });
}

/** `chain`'s pool account at `at`, its data changed by `change`. */
function changePool(
  chain: FakeChain,
  at: Address,
  change: (data: Uint8Array) => void
) {
  const account = chain.accounts.get(at)!;
  const data = Uint8Array.from(account.data);
  change(data);
  chain.set({ ...account, data });
}

describe("a token on DLMM Pro in the market's snapshot", () => {
  test("its numbers: the price and the market cap from its pool, trusted with exactly what the program's pull took, the rest from its launch record", async () => {
    const pull = RECORDED_PULLS[0];
    const life = recordedToken("life");
    const market = await marketOf({
      number: 9,
      state: pull,
      vaultTokens: BigInt(pull.vaultTokens),
      pulls: 2,
      lastPullAt: 1_800_100_000n,
    });
    const sqrtPrice = BigInt(pull.before.sqrtPrice);
    expect(market).toEqual({
      number: 9,
      mint: life.mint as Address,
      pool: life.pool as Address,
      // Where DLMM Pro had the pool when the pull came.
      sqrtPrice,
      // DLMM Pro's own count of what the pool's liquidity was paid in SOL.
      feesTaken: decodeDlmmPool(recordedBytes(pull.pool)).feeGrowthGlobalY,
      // The price times the supply, as for any token: 234.503756757 SOL.
      marketCapLamports: tokenMarketCapLamports(sqrtPrice),
      // What the real pull paid out of the pool, apart from the position's
      // fees: 53.131052542 SOL.
      trustedWithLamports: BigInt(pull.liquidityLamports),
      launchedAt: 1_800_000_600,
      presaleTokens: 204_796_933_639n,
      unpaidTickets: 0,
      pulls: 2,
      lastPullAt: 1_800_100_000,
      restartPending: false,
      atMinimum: false,
    });
    expect(market.trustedWithLamports).toBe(53_131_052_542n);
    expect(market.marketCapLamports).toBe(234_503_756_757n);
  });

  test("trusted with is what each of the real program's pulls took, to the lamport: on the floor, with dust, with half the vault, emptied", async () => {
    const outcomes = new Set<string>();
    for (const [i, pull] of RECORDED_PULLS.entries()) {
      const { snapshot } = await snapshotOf({
        number: 1,
        state: pull,
        vaultTokens: BigInt(pull.vaultTokens),
        orderLamports: BigInt(pull.orderLamports),
        orderSaleTokens: BigInt(pull.orderSaleTokens),
      });
      const at = `pulls[${i}] ${pull.token}: ${pull.note}`;
      expect({
        at,
        leftOut: snapshot.leftOut,
        trustedWith: snapshot.tokens[0]?.trustedWithLamports,
      }).toEqual({
        at,
        leftOut: 0,
        trustedWith: BigInt(pull.liquidityLamports),
      });
      outcomes.add(
        pull.liquidityLamports !== "0"
          ? "took"
          : pull.before.sqrtPrice === RECORDED_TEMPLATE.floorSqrtPrice
            ? "on the floor"
            : "dust"
      );
    }
    expect(outcomes).toEqual(new Set(["took", "on the floor", "dust"]));
    expect(RECORDED_PULLS.length).toBeGreaterThanOrEqual(11);
  });

  test("the price, the market cap and the fee count are the pool's own at every moment the record kept, of every token, the emptied pool's too", async () => {
    for (const { at, state, standing } of MOMENTS) {
      const { snapshot } = await snapshotOf({ number: 1, state });
      const sqrtPrice = BigInt(standing.sqrtPrice);
      expect({
        at,
        leftOut: snapshot.leftOut,
        mint: snapshot.tokens[0]?.mint,
        sqrtPrice: snapshot.tokens[0]?.sqrtPrice,
        marketCapLamports: snapshot.tokens[0]?.marketCapLamports,
        feesTaken: snapshot.tokens[0]?.feesTaken,
      }).toEqual({
        at,
        leftOut: 0,
        mint: recordedToken(state.token).mint as Address,
        sqrtPrice,
        marketCapLamports: tokenMarketCapLamports(sqrtPrice),
        feesTaken: decodeDlmmPool(recordedBytes(state.pool)).feeGrowthGlobalY,
      });
    }
    // 9 launches, 29 trades, 5 claims and 11 pulls, of 11 tokens.
    expect(MOMENTS.length).toBeGreaterThanOrEqual(54);
    expect(
      new Set(MOMENTS.map(({ state }) => state.token)).size
    ).toBeGreaterThanOrEqual(11);
  });

  test("nobody can sell where DLMM Pro refused a sale with the pool on its floor; somebody can wherever a recorded sale brought lamports", async () => {
    const floor = RECORDED_TEMPLATE.floorSqrtPrice;
    const sales = RECORDED_TRADES.filter((trade) => trade.side === "sell");
    const refusedOnTheFloor = sales.filter(
      (trade) => !trade.landed && trade.before.sqrtPrice === floor
    );
    const paid = sales.filter(
      (trade) => trade.landed && BigInt(trade.amountOut ?? "0") > 0n
    );
    // After a pull, and with the floor's tick crossed; and seven sales, of
    // a few base units to everything a trader held.
    expect(refusedOnTheFloor.length).toBeGreaterThanOrEqual(2);
    expect(paid.length).toBeGreaterThanOrEqual(7);
    for (const [trades, atMinimum] of [
      [refusedOnTheFloor, true],
      [paid, false],
    ] as const)
      for (const trade of trades) {
        const market = await marketOf({ number: 1, state: trade });
        expect({ at: trade.note, atMinimum: market.atMinimum }).toEqual({
          at: trade.note,
          atMinimum,
        });
      }
    // The pulls that found the floor, and the emptied pool: nothing to sell
    // into there either.
    const onTheFloor = RECORDED_PULLS.filter(
      (pull) => pull.before.sqrtPrice === floor
    );
    expect(onTheFloor.length).toBeGreaterThanOrEqual(3);
    for (const pull of onTheFloor)
      expect([
        pull.note,
        (await marketOf({ number: 1, state: pull })).atMinimum,
      ]).toEqual([pull.note, true]);
  });

  test("its fee count rises with every recorded trade that paid the pool's liquidity part of its fee, and with no other", async () => {
    const feesAt = new Map<RecordedState, bigint>();
    for (const trade of RECORDED_TRADES)
      feesAt.set(
        trade,
        (await marketOf({ number: 1, state: trade })).feesTaken
      );
    let rose = 0;
    let stayed = 0;
    for (const name of ["life", "thin"]) {
      const trades = RECORDED_TRADES.filter((trade) => trade.token === name);
      for (let i = 0; i + 1 < trades.length; i++) {
        const [trade, next] = [trades[i], trades[i + 1]];
        // Between two trades the record has pulls and claims too, and a
        // pull's own sale pays the pool's liquidity nothing (recorded.test.ts).
        const paid = trade.landed && BigInt(trade.event?.mmFee ?? "0") > 0n;
        const [before, after] = [feesAt.get(trade)!, feesAt.get(next)!];
        expect({
          at: trade.note,
          rose: after > before,
          fell: after < before,
        }).toEqual({ at: trade.note, rose: paid, fell: false });
        if (paid) rose++;
        else stayed++;
      }
    }
    // A trade the fee was all of (one lamport), a sale worth less than a
    // lamport, and the sales DLMM Pro refused leave it where it was.
    expect(rose).toBeGreaterThanOrEqual(20);
    expect(stayed).toBeGreaterThanOrEqual(5);
  });

  test("the pull's order is the one the token's own DLMM Pro record names: twice it is taken, a lamport less stays", async () => {
    const dust = RECORDED_PULLS[2];
    expect(dust.note).toBe(
      "the position holds less than twice the order: the dust stays"
    );
    const floor = BigInt(RECORDED_TEMPLATE.floorSqrtPrice);
    // The program's sale for an order: half of what it takes at the floor.
    const saleOf = (order: bigint) => (order << 128n) / (floor * floor) / 2n;
    const trustedWith = async (orderLamports: bigint) =>
      (
        await marketOf({
          number: 1,
          state: dust,
          vaultTokens: BigInt(dust.vaultTokens),
          orderLamports,
          orderSaleTokens: saleOf(orderLamports),
        })
      ).trustedWithLamports;
    // The position holds 984,999 lamports. The template's order of 0.001
    // SOL wants twice that, and the real pull took nothing.
    expect(saleOf(BigInt(RECORDED_TEMPLATE.orderLamports))).toBe(
      BigInt(RECORDED_TEMPLATE.orderSaleTokens)
    );
    expect(await trustedWith(BigInt(RECORDED_TEMPLATE.orderLamports))).toBe(0n);
    // An order of 492,500 lamports wants 985,000: still nothing.
    expect(await trustedWith(492_500n)).toBe(0n);
    // One of 492,499 wants 984,998: taken, less half the 1.5% fee on the
    // 246,249 lamports such an order pays for its sale (recorded.test.ts).
    expect(await trustedWith(492_499n)).toBe(984_999n - 1_847n);
  });
});

describe("a DLMM Pro pool that isn't Bench's shape any more", () => {
  /** The pool of `life` before its first pull, holding 53 SOL of the owner's, changed by `change`. */
  async function changed(change: (data: Uint8Array) => void) {
    const pull = RECORDED_PULLS[0];
    const chain = createFakeChain();
    const programAddress = freshProgram();
    const token = await writeDlmmLiveToken(chain, {
      number: 1,
      state: pull,
      vaultTokens: BigInt(pull.vaultTokens),
      programAddress,
    });
    const before = await readMarketSnapshot(
      deps(chain, [token], programAddress)
    );
    changePool(chain, token.pool, change);
    const after = await readMarketSnapshot(
      deps(chain, [token], programAddress)
    );
    return {
      before: before.tokens[0],
      after: after.tokens[0],
      leftOut: after.leftOut,
      pool: decodeDlmmPool(chain.accounts.get(token.pool)!.data),
      bench: benchPoolOf({
        address: token.pool,
        mint: token.mint,
        pool: chain.accounts.get(token.pool)!,
        floorTickArray: chain.accounts.get(token.tickArrayLower)!,
        topTickArray: chain.accounts.get(token.tickArrayUpper)!,
      }),
    };
  }

  test("opened by DLMM Pro, still Bench's range alone: everything as before but trusted with, which is 0 (the program refuses its pull)", async () => {
    const { before, after, pool, bench } = await changed((data) => {
      data[OPENED_AT] = 1;
    });
    // The mark, read by the app's own decoder; the pool still reads as Bench's.
    expect(dlmmPoolOpened(pool)).toBe(true);
    expect(bench?.opened).toBe(true);
    expect(before.trustedWithLamports).toBe(53_131_052_542n);
    expect(after).toEqual({ ...before, trustedWithLamports: 0n });
  });

  test("opened and joined by others: the token stays, with the price from the pool, trusted with 0, sellable above its floor", async () => {
    const { before, after, leftOut, pool, bench } = await changed((data) => {
      data[OPENED_AT] = 1;
      // Somebody's liquidity in tick array 0, beside Bench's two.
      data[BITMAP_AT + 8 * 8] |= 1;
    });
    expect(tickArraysInBitmap(pool.tickArrayBitmap)).toHaveLength(3);
    expect(bench).toBeNull();
    expect(leftOut).toBe(0);
    expect(after).toEqual({
      ...before,
      sqrtPrice: pool.sqrtPrice,
      feesTaken: pool.feeGrowthGlobalY,
      marketCapLamports: tokenMarketCapLamports(pool.sqrtPrice),
      trustedWithLamports: 0n,
      atMinimum: false,
    });
    expect(after.sqrtPrice).toBe(BigInt(RECORDED_PULLS[0].before.sqrtPrice));
  });

  test("swaps switched off: the token stays, with the price from the pool and trusted with 0", async () => {
    const { before, after, pool, bench } = await changed((data) => {
      data[POOL_STATUS_AT] |= 1;
    });
    expect(pool.poolStatus & 1).toBe(1);
    expect(bench).toBeNull();
    expect(after).toEqual({ ...before, trustedWithLamports: 0n });
  });

  test("adding switched off, or a bit this app doesn't know: still Bench's pool, trades as before, but trusted with 0 (DLMM Pro refuses the pull)", async () => {
    for (const bits of [2, 4, 0x80]) {
      const { before, after, pool, bench } = await changed((data) => {
        data[POOL_STATUS_AT] |= bits;
      });
      expect(pool.poolStatus).toBe(bits);
      expect(dlmmPoolPaused(pool)).toBe(true);
      // The trade box still quotes it: only "trusted with" changes.
      expect(bench).not.toBeNull();
      expect(before.trustedWithLamports).toBe(53_131_052_542n);
      expect(after).toEqual({ ...before, trustedWithLamports: 0n });
    }
  });

  test("emptied by a pull: the token stays, on its floor, where nobody can sell, and trusted with 0", async () => {
    for (const state of [RECORDED_PULLS[10], RECORDED_TRADES[28]]) {
      const pool = decodeDlmmPool(recordedBytes(state.pool));
      // Nothing left in it: no tick array in its bitmap, nothing active.
      expect([pool.tickArrayBitmap, pool.liquidity]).toEqual([0n, 0n]);
      const market = await marketOf({ number: 1, state });
      const floor = BigInt(RECORDED_TEMPLATE.floorSqrtPrice);
      expect(market).toMatchObject({
        sqrtPrice: floor,
        // The market cap at the floor: the snapped start of 100.017 SOL.
        marketCapLamports: 100_017_488_818n,
        feesTaken: pool.feeGrowthGlobalY,
        trustedWithLamports: 0n,
        atMinimum: true,
      });
    }
    expect(RECORDED_PULLS[10].note).toBe("an empty pool");
    expect(RECORDED_TRADES[28].note).toBe("into a pool that holds nothing");
  });

  test("a pool whose floor isn't the one its DLMM Pro record names: the program would refuse its pull, so trusted with 0", async () => {
    const pull = RECORDED_PULLS[0];
    const right = await marketOf({ number: 1, state: pull });
    const wrong = await marketOf({
      number: 1,
      state: pull,
      floorSqrtPrice: BigInt(RECORDED_TEMPLATE.floorSqrtPrice) + 1n,
    });
    expect(right.trustedWithLamports).toBe(BigInt(pull.liquidityLamports));
    expect(wrong).toEqual({ ...right, trustedWithLamports: 0n });
  });
});

describe("what a snapshot reads for DLMM Pro tokens", () => {
  test("the launch records in one request, the DLMM Pro tokens' records in the next, then each token's accounts in one request, both AMMs packed together", async () => {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    const first = await writeLiveToken(chain, {
      number: 1,
      sol: SOL,
      programAddress,
    });
    const life = await writeDlmmLiveToken(chain, {
      number: 2,
      state: RECORDED_PULLS[0],
      programAddress,
    });
    const third = await writeLiveToken(chain, { number: 3, programAddress });
    const thin = await writeDlmmLiveToken(chain, {
      number: 4,
      state: RECORDED_PULLS[6],
      programAddress,
    });
    const listed = [thin, first, life, third];
    const snapshot = await readMarketSnapshot(
      deps(chain, listed, programAddress)
    );
    expect(snapshot.tokens.map(({ number }) => number)).toEqual([1, 2, 3, 4]);
    expect(snapshot.leftOut).toBe(0);
    const accounts = [
      // A DLMM Pro token: its pool, the pool's two tick arrays as its
      // record names them, and its vault; no position.
      thin.pool,
      thin.tickArrayLower,
      thin.tickArrayUpper,
      thin.vault,
      // A DAMM v2 token: its pool, the program's position and its vault.
      first.pool,
      first.position,
      first.vault,
      life.pool,
      life.tickArrayLower,
      life.tickArrayUpper,
      life.vault,
      third.pool,
      third.position,
      third.vault,
    ];
    expect(chain.requests).toEqual([
      listed.map((token) => token.launchRecord),
      [thin.dlmmRecord, life.dlmmRecord],
      accounts,
    ]);
    // And nothing one by one, which a node could answer from another slot.
    expect(chain.reads).toEqual(chain.requests.flat());
    // The tick arrays are the recorded tokens' own.
    expect([life.tickArrayLower, life.tickArrayUpper]).toEqual([
      recordedToken("life").floorTickArray as Address,
      recordedToken("life").topTickArray as Address,
    ]);

    // The next snapshot: the DLMM Pro records are kept, and only the launch
    // records and the tokens' accounts are read again.
    chain.requests.length = 0;
    expect(
      await readMarketSnapshot(deps(chain, listed, programAddress))
    ).toEqual(snapshot);
    expect(chain.requests).toEqual([
      listed.map((token) => token.launchRecord),
      accounts,
    ]);
  });

  test("at most 100 addresses a request, packed in the order listed, and a token's accounts never apart: 350 tokens, two of every five on DLMM Pro", async () => {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    // Five tokens make 17 addresses, so whole requests of 100 addresses
    // would cut tokens apart.
    const onDlmm = (number: number) => number % 5 === 0 || number % 5 === 2;
    const tokens: (MarketTestToken | DlmmTestToken)[] = [];
    for (let number = 1; number <= 350; number++)
      tokens.push(
        onDlmm(number)
          ? await writeDlmmLiveToken(chain, {
              number,
              state: RECORDED_PULLS[0],
              vaultTokens: BigInt(RECORDED_PULLS[0].vaultTokens),
              // More DLMM Pro tokens than the record has: its pool, under
              // a mint and an address of their own.
              as: {
                mint: addressOf(0xd1, number),
                pool: addressOf(0xd2, number),
              },
              programAddress,
            })
          : await writeLiveToken(chain, { number, sol: SOL, programAddress })
      );
    // Listed in no particular order.
    const listed = [...tokens].reverse();
    const snapshot = await readMarketSnapshot(
      deps(chain, listed, programAddress)
    );
    expect(snapshot.leftOut).toBe(0);
    expect(snapshot.tokens.map(({ number }) => number)).toEqual(
      tokens.map(({ number }) => number)
    );
    // Each DLMM Pro token as the recorded pool it was written from.
    for (const market of snapshot.tokens.filter(({ number }) => onDlmm(number)))
      expect(market.trustedWithLamports).toBe(53_131_052_542n);

    const dlmm = listed.filter(
      (token): token is DlmmTestToken => "dlmmRecord" in token
    );
    expect(dlmm).toHaveLength(140);
    const groups = listed.map((token) =>
      "dlmmRecord" in token
        ? [token.pool, token.tickArrayLower, token.tickArrayUpper, token.vault]
        : [token.pool, token.position, token.vault]
    );
    const sizes = chain.requests.map((request) => request.length);
    // The launch records, then the DLMM Pro records, 100 a request each, in
    // the order listed.
    expect(sizes.slice(0, 6)).toEqual([100, 100, 100, 50, 100, 40]);
    expect(chain.requests.slice(0, 4).flat()).toEqual(
      listed.map((token) => token.launchRecord)
    );
    expect(chain.requests.slice(4, 6).flat()).toEqual(
      dlmm.map((token) => token.dlmmRecord)
    );
    // Then the tokens' accounts: every group whole, in the order listed,
    // each request filled as far as the next group fits.
    const requests = chain.requests.slice(6);
    expect(requests.flat()).toEqual(groups.flat());
    let next = 0;
    for (const request of requests) {
      expect(request.length).toBeLessThanOrEqual(100);
      let at = 0;
      while (
        next < groups.length &&
        at + groups[next].length <= request.length
      ) {
        expect(request.slice(at, at + groups[next].length)).toEqual(
          groups[next]
        );
        at += groups[next].length;
        next++;
      }
      expect(at).toBe(request.length);
      if (next < groups.length)
        expect(request.length + groups[next].length).toBeGreaterThan(100);
    }
    expect(next).toBe(groups.length);

    // The next snapshot asks for no DLMM Pro record.
    chain.requests.length = 0;
    await readMarketSnapshot(deps(chain, listed, programAddress));
    expect(chain.requests.map((request) => request.length).slice(0, 4)).toEqual(
      [100, 100, 100, 50]
    );
    expect(chain.requests.slice(4).flat()).toEqual(groups.flat());
  });

  test("a DLMM Pro token's record is read once and kept for good; one that can't be read is asked for again until it can", async () => {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    const life = await writeDlmmLiveToken(chain, {
      number: 1,
      state: RECORDED_PULLS[0],
      programAddress,
    });
    const thin = await writeDlmmLiveToken(chain, {
      number: 2,
      state: RECORDED_PULLS[6],
      programAddress,
    });
    const thinRecord = chain.accounts.get(thin.dlmmRecord)!;
    chain.accounts.delete(thin.dlmmRecord);
    const look = async () => {
      chain.requests.length = 0;
      const snapshot = await readMarketSnapshot(
        deps(chain, [life, thin], programAddress)
      );
      return {
        shown: snapshot.tokens.map(({ number }) => number),
        leftOut: snapshot.leftOut,
        recordsAsked: chain.requests.filter((request) =>
          request.some((at) => at === life.dlmmRecord || at === thin.dlmmRecord)
        ),
      };
    };
    // Without its record a token is left out, and costs no more requests.
    expect(await look()).toEqual({
      shown: [1],
      leftOut: 1,
      recordsAsked: [[life.dlmmRecord, thin.dlmmRecord]],
    });
    expect(chain.requests).toHaveLength(3);
    // Kept: its record gone from the chain, the token is read all the same,
    // and its record isn't asked for again. The missing one is.
    chain.accounts.delete(life.dlmmRecord);
    expect(await look()).toEqual({
      shown: [1],
      leftOut: 1,
      recordsAsked: [[thin.dlmmRecord]],
    });
    // Once it shows, the token is in the snapshot, and its record is kept.
    chain.set(thinRecord);
    expect(await look()).toEqual({
      shown: [1, 2],
      leftOut: 0,
      recordsAsked: [[thin.dlmmRecord]],
    });
    expect(await look()).toEqual({
      shown: [1, 2],
      leftOut: 0,
      recordsAsked: [],
    });
    expect(chain.requests).toHaveLength(2);
  });

  test("a request that fails, or an answer that doesn't line up, while the DLMM Pro records are read: the snapshot rejects, and nothing of it is kept", async () => {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    const token = await writeDlmmLiveToken(chain, {
      number: 1,
      state: RECORDED_PULLS[0],
      programAddress,
    });
    let requests = 0;
    /** The chain, but every second request answered by `answer`: the DLMM Pro records' in each snapshot. */
    const second = (
      answer: (
        addresses: readonly Address[]
      ) => Promise<(ChainAccount | null)[]>
    ): MarketChainDependencies => ({
      ...deps(chain, [token], programAddress),
      reader: {
        getAccounts: async (addresses) => {
          requests += 1;
          return requests % 2 === 0
            ? answer(addresses)
            : chain.reader.getAccounts(addresses);
        },
      },
    });
    await expect(
      readMarketSnapshot(
        second(async () => {
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        })
      )
    ).rejects.toThrow();
    const short = await readMarketSnapshot(
      second(async (addresses) =>
        (await chain.reader.getAccounts(addresses)).slice(1)
      )
    ).catch((thrown: Error) => thrown);
    expect((short as Error).message).toBe(
      "The accounts read don't match the ones asked for"
    );
    expect(requests).toBe(4);
    // Nothing was kept: the next snapshot asks for the record again.
    chain.requests.length = 0;
    expect(
      (await readMarketSnapshot(deps(chain, [token], programAddress))).leftOut
    ).toBe(0);
    expect(chain.requests[1]).toEqual([token.dlmmRecord]);
  });
});

describe("a DLMM Pro token that can't be read is left out and counted, never guessed", () => {
  /** Breaks one thing of a token; what it returns is awaited, so it may be async. */
  type Break = (chain: FakeChain, token: DlmmTestToken) => unknown;
  const account = (chain: FakeChain, at: Address) => chain.accounts.get(at)!;
  /** `at`'s account with 32 bytes at `offset` taken from another address. */
  const rewritten = (chain: FakeChain, at: Address, offset: number) => {
    const data = Uint8Array.from(account(chain, at).data);
    data.set(new Uint8Array(32).fill(9), offset);
    chain.set({ ...account(chain, at), data });
  };
  /** The token's DLMM Pro record with another tick spacing. */
  const respaced = (
    chain: FakeChain,
    token: DlmmTestToken,
    spacing: number
  ) => {
    const record = account(chain, token.dlmmRecord);
    chain.set({
      ...record,
      data: Uint8Array.from(
        getDlmmPoolEncoder().encode({
          ...getDlmmPoolDecoder().decode(record.data),
          tickSpacing: spacing,
        })
      ),
    });
  };

  /** A good DLMM Pro token, the broken one, and another good one: only the broken one goes. */
  async function leftOutBy(what: string, damage: Break) {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    const good = await writeDlmmLiveToken(chain, {
      number: 1,
      state: RECORDED_PULLS[0],
      vaultTokens: BigInt(RECORDED_PULLS[0].vaultTokens),
      programAddress,
    });
    const broken = await writeDlmmLiveToken(chain, {
      number: 2,
      state: RECORDED_PULLS[6],
      programAddress,
    });
    // Right after its launch with a trusted sale of 1 SOL (launches[3]).
    const alsoGood = await writeDlmmLiveToken(chain, {
      number: 3,
      state: RECORDED_LAUNCHES[3],
      programAddress,
    });
    await damage(chain, broken);
    const snapshot = await readMarketSnapshot(
      deps(chain, [good, broken, alsoGood], programAddress)
    );
    expect([what, snapshot.tokens.map(({ number }) => number)]).toEqual([
      what,
      [1, 3],
    ]);
    expect([what, snapshot.leftOut]).toEqual([what, 1]);
    expect(snapshot.tokens[0].trustedWithLamports).toBe(
      BigInt(RECORDED_PULLS[0].liquidityLamports)
    );
  }

  test("its launch record names an AMM this app has no code for", async () => {
    for (const amm of [2, 255])
      await leftOutBy(`AMM ${amm}`, (chain, token) =>
        nameAmm(chain, token.launchRecord, amm)
      );
  });

  test("a DAMM v2 token whose launch record names an AMM this app has no code for: left out, not read as DAMM v2's", async () => {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    const shown = await writeLiveToken(chain, {
      number: 1,
      sol: SOL,
      programAddress,
    });
    const unknown = await writeLiveToken(chain, {
      number: 2,
      sol: SOL,
      programAddress,
    });
    nameAmm(chain, unknown.launchRecord, 2);
    const snapshot = await readMarketSnapshot(
      deps(chain, [shown, unknown], programAddress)
    );
    expect(snapshot.tokens.map(({ number }) => number)).toEqual([1]);
    expect(snapshot.leftOut).toBe(1);
    // Nothing of it is read past its launch record.
    expect(chain.requests).toEqual([
      [shown.launchRecord, unknown.launchRecord],
      [shown.pool, shown.position, shown.vault],
    ]);
  });

  test("its DLMM Pro record is missing, isn't the program's, or isn't of this token and its pool", async () => {
    const breaks: Record<string, Break> = {
      "no record": (chain, token) => chain.accounts.delete(token.dlmmRecord),
      "lamports someone sent to the record's address": (chain, token) =>
        chain.set({
          ...account(chain, token.dlmmRecord),
          owner: SYSTEM_PROGRAM,
          data: new Uint8Array(),
        }),
      "a record another program owns": (chain, token) =>
        chain.set({
          ...account(chain, token.dlmmRecord),
          owner: OTHER_PROGRAM,
        }),
      "a record of another size": (chain, token) => {
        const record = account(chain, token.dlmmRecord);
        chain.set({ ...record, data: record.data.subarray(0, 412) });
      },
      "a record with another discriminator": (chain, token) => {
        const record = account(chain, token.dlmmRecord);
        chain.set({
          ...record,
          data: Uint8Array.from(record.data, (byte, i) => (i ? byte : ~byte)),
        });
      },
      // The mint behind the discriminator, then the pool.
      "a record of another mint": (chain, token) =>
        rewritten(chain, token.dlmmRecord, 8),
      "a record naming another pool": (chain, token) =>
        rewritten(chain, token.dlmmRecord, 40),
      // A Bench pool of the same token at another address, which the record
      // names while the launch record names the pool the token launched in.
      "a record naming another Bench pool of the token": async (
        chain,
        token
      ) => {
        const launchRecord = account(chain, token.launchRecord);
        await writeDlmmLiveToken(chain, {
          number: 2,
          state: RECORDED_PULLS[6],
          as: { mint: token.mint, pool: addressOf(0xd2, 2) },
          // The chain's program: the one that owns the token's records.
          programAddress: launchRecord.owner,
        });
        // The launch record as it was, naming the first pool.
        chain.set(launchRecord);
      },
      // No record the program writes: its range has no tick arrays.
      "a record whose range no pool can have": (chain, token) =>
        respaced(chain, token, 0),
      // And so: no snapshot fails for it, whatever its pool reads as.
      "a record whose range no pool can have, of a pool whose swaps are off": (
        chain,
        token
      ) => {
        respaced(chain, token, 0);
        changePool(chain, token.pool, (data) => {
          data[POOL_STATUS_AT] |= 1;
        });
      },
    };
    for (const [what, damage] of Object.entries(breaks))
      await leftOutBy(what, damage);
  });

  test("its pool, a tick array or its vault is missing, isn't DLMM Pro's or SPL Token's, or isn't the token's", async () => {
    const breaks: Record<string, Break> = {
      "no pool": (chain, token) => chain.accounts.delete(token.pool),
      "a pool another program owns": (chain, token) =>
        chain.set({
          ...account(chain, token.pool),
          owner: OTHER_PROGRAM,
        }),
      "a pool shorter than a pool's header": (chain, token) => {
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
      "no tick array of the top": (chain, token) =>
        chain.accounts.delete(token.tickArrayUpper),
      "a tick array another program owns": (chain, token) =>
        chain.set({
          ...account(chain, token.tickArrayUpper),
          owner: OTHER_PROGRAM,
        }),
      "a tick array of another pool": (chain, token) =>
        rewritten(chain, token.tickArrayLower, 8),
      "the top's tick array where the floor's should be": (chain, token) =>
        chain.set({
          ...account(chain, token.tickArrayLower),
          data: account(chain, token.tickArrayUpper).data,
        }),
      "no vault": (chain, token) => chain.accounts.delete(token.vault),
      "a vault SPL Token doesn't own": (chain, token) =>
        chain.set({ ...account(chain, token.vault), owner: SYSTEM_PROGRAM }),
      "a vault of another mint": (chain, token) => {
        const vault = account(chain, token.vault);
        const data = Uint8Array.from(vault.data);
        data[0] ^= 1;
        chain.set({ ...vault, data });
      },
    };
    for (const [what, damage] of Object.entries(breaks))
      await leftOutBy(what, damage);
    // What the tick arrays' breaks change, read by the app's own decoder.
    const lower = decodeDlmmTickArray(
      recordedBytes(RECORDED_PULLS[6].floorTickArray)
    );
    expect(lower.pool).toBe(recordedToken("thin").pool as Address);
  });

  test("the launch record's AMM decides: DLMM Pro's accounts under DAMM v2's byte, and DAMM v2's under DLMM Pro's, are no token", async () => {
    const chain = createFakeChain();
    const programAddress = freshProgram();
    // Recorded on DLMM Pro, its launch record saying DAMM v2.
    const dlmm = await writeDlmmLiveToken(chain, {
      number: 1,
      state: RECORDED_PULLS[0],
      amm: 0,
      programAddress,
    });
    // A DAMM v2 token whose launch record says DLMM Pro: it has no DLMM Pro
    // record to name its pool's accounts.
    const damm = await writeLiveToken(chain, {
      number: 2,
      sol: SOL,
      programAddress,
    });
    nameAmm(chain, damm.launchRecord, 1);
    const snapshot = await readMarketSnapshot(
      deps(chain, [dlmm, damm], programAddress)
    );
    expect(snapshot).toEqual({ tokens: [], leftOut: 2 });
    // DAMM v2's accounts were asked for the one, its DLMM Pro record for
    // the other, and nothing else.
    expect(chain.requests).toEqual([
      [dlmm.launchRecord, damm.launchRecord],
      [await findDlmmPoolRecordAddress(damm.mint, programAddress)],
      [dlmm.pool, dlmm.position, dlmm.vault],
    ]);
  });
});

describe("what a snapshot says of a DLMM Pro token", () => {
  test("the fields of a DAMM v2 token's numbers, and none of the program's accounts behind them", async () => {
    const { token, snapshot } = await snapshotOf({
      number: 6,
      state: RECORDED_PULLS[0],
    });
    const [market] = snapshot.tokens;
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
    for (const behind of [
      token.dlmmRecord,
      token.launchRecord,
      token.tickArrayLower,
      token.tickArrayUpper,
      token.vault,
      token.reserveX,
      token.position,
    ])
      expect(Object.values(market)).not.toContain(behind);
  });
});
