/**
 * What the trade box reads for a token on DLMM Pro (chain.ts:
 * loadTradeState), on the pools Bench's program created against mainnet's
 * DLMM Pro build and the record kept of them
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json): today's
 * request, then, on the first read of a pool, the one with the two tick
 * arrays of its range, worked out from the pool account; every later read
 * one request. And no state for any pool a quote can't be made on.
 *
 * The tick arrays are kept per pool for as long as the module lives, which
 * is the whole of this file: each test reads pools no other test reads.
 * No network:
 *   bun test --conditions=react-server app/lib/trade/chain.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import record from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findTokenNumberPda,
  findTokenStatePda,
  getLaunchRecordEncoder,
  getTokenNumberEncoder,
  getTokenStateEncoder,
  LAUNCH_SEED,
  SalePhase,
} from "../../generated/bench";
import { decodeDlmmPool, DLMM_POOL_HEADER_SIZE } from "../dlmm/accounts";
import { findDlmmRangeTickArrays } from "../dlmm/addresses";
import { benchPoolOf, inspectBenchPool } from "../dlmm/pool";
import { isDlmmPool } from "../amm/trade";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { stateNamed } from "../dlmm/test-pools";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  loadTradeState,
  type TradeChainAccount,
  type TradeChainReader,
} from "./chain";
import { findReferralAccount } from "./referral";

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
/** The member's two token accounts: any two addresses do, the reader is asked for exactly these. */
const TOKENS = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const WSOL = "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck" as Address;
const member = { wallet: WALLET, tokens: TOKENS, wsol: WSOL };
const [OWN_STATE] = await findTokenStatePda(
  { owner: WALLET },
  { programAddress: BENCH_PROGRAM_ADDRESS }
);
const REFERRAL = await findReferralAccount(TREASURY);

/** Where in a pool account the access rule's "target reached" byte sits (pool.test.ts). */
const REACHED_AT = DLMM_POOL_HEADER_SIZE + 96 + 17;
/** Where in a pool account its token X and its status sit (accounts.ts). */
const TOKEN_X_AT = 8;
const STATUS_AT = 566;

// ---------------------------------------------------------------- the record

/** The accounts the record keeps of a pool at one moment, base64. */
type Accounts = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
};

const bytes = (base64: string): Uint8Array =>
  new Uint8Array(getBase64Encoder().encode(base64));
const dlmm = (data: Uint8Array): TradeChainAccount => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  lamports: 7_000_000n,
  data,
});

function tokenNamed(name: string) {
  const found = record.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`the record has no token "${name}"`);
  return found;
}

/** A token of the record, its addresses, and its pool's accounts as they stood at `vector`. */
function poolAt(vector: Accounts) {
  const token = tokenNamed(vector.token);
  return {
    mint: address(token.mint),
    pool: address(token.pool),
    floor: address(token.floorTickArray),
    top: address(token.topTickArray),
    accounts: {
      pool: dlmm(bytes(vector.pool)),
      floor: dlmm(bytes(vector.floorTickArray)),
      top: dlmm(bytes(vector.topTickArray)),
    },
  };
}
type Recorded = ReturnType<typeof poolAt>;

/** A token's state right after its launch. */
const launched = (name: string): Recorded =>
  poolAt(record.launches.find((launch) => launch.token === name)!);

/** The pool as the trade box must read it from those accounts. */
const benchOf = (at: Recorded) =>
  benchPoolOf({
    address: at.pool,
    mint: at.mint,
    pool: at.accounts.pool,
    floorTickArray: at.accounts.floor,
    topTickArray: at.accounts.top,
  });

/** `data` with `change` made to a copy. */
function changed(data: Uint8Array, change: (copy: Uint8Array) => void) {
  const copy = Uint8Array.from(data);
  change(copy);
  return copy;
}

// ---------------------------------------------------------------- Bench's records of a token

const NUMBER = 41;

async function numberRecordOf(mint: Address, number = NUMBER) {
  const [where] = await findTokenNumberPda(
    { number },
    { programAddress: BENCH_PROGRAM_ADDRESS }
  );
  const account: TradeChainAccount = {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 1_180_000n,
    data: Uint8Array.from(getTokenNumberEncoder().encode({ mint, bump: 255 })),
  };
  return { where, account };
}

async function launchRecordOf(
  mint: Address,
  fields: { pool: Address; amm?: number; mint?: Address }
) {
  const [where] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [LAUNCH_SEED, getAddressEncoder().encode(mint)],
  });
  const account: TradeChainAccount = {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 2_018_400n,
    data: Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint: fields.mint ?? mint,
        pool: fields.pool,
        position: OTHER,
        launchedAt: 1_763_600_000n,
        tokensBought: 206_811_793n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 254,
        positionNftMintBump: 253,
        restartPending: false,
        pulls: 0,
        lastPullAt: 0n,
        amm: fields.amm ?? AMM_DLMM_PRO,
        reserved: new Uint8Array(50),
      })
    ),
  };
  return { where, account };
}

function tokenAccount(fields: {
  mint: Address;
  owner: Address;
  amount?: bigint;
}): TradeChainAccount {
  const data = new Uint8Array(165);
  const key = getAddressEncoder();
  data.set(key.encode(fields.mint), 0);
  data.set(key.encode(fields.owner), 32);
  new DataView(data.buffer).setBigUint64(64, fields.amount ?? 0n, true);
  data[108] = 1;
  return { owner: TOKEN_PROGRAM_ADDRESS, lamports: 2_039_280n, data };
}

function tokenStateOf(mint: Address): TradeChainAccount {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 1_600_000n,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        owner: WALLET,
        mint,
        number: 9,
        phase: SalePhase.Live,
        createdAt: 1_762_700_000n,
        bump: 255,
        tokenVaultBump: 254,
        saleVaultBump: 253,
        presaleTotal: 0n,
        depositors: 0,
        closedAt: 0n,
        reopenedAt: 0n,
        reserved: new Uint8Array(36),
      })
    ),
  };
}

// ---------------------------------------------------------------- the chain

type World = Record<string, TradeChainAccount | null>;

/**
 * A reader over `worlds`, the chain as it stands at each request in turn
 * (the last one from then on), which writes down what it was asked.
 */
function chain(...worlds: World[]) {
  const asked: Address[][] = [];
  const reader: TradeChainReader = {
    async accounts(addresses) {
      const world = worlds[Math.min(asked.length, worlds.length - 1)];
      asked.push([...addresses]);
      return addresses.map((where) => world[where] ?? null);
    },
    async latestBlockhash() {
      throw new Error("not asked for here");
    },
    async minimumBalance() {
      throw new Error("not asked for here");
    },
  };
  return { reader, asked };
}

/** A token of the record live on Bench, its pool as it stood at `at`: the chain's accounts, and what is asked. */
async function worldOf(
  at: Recorded,
  more: World = {},
  record: { pool?: Address; amm?: number; mint?: Address } = {}
) {
  const number = await numberRecordOf(at.mint);
  const launch = await launchRecordOf(at.mint, { pool: at.pool, ...record });
  const world: World = {
    [at.pool]: at.accounts.pool,
    [at.floor]: at.accounts.floor,
    [at.top]: at.accounts.top,
    [number.where]: number.account,
    [launch.where]: launch.account,
    ...more,
  };
  return { world, number: number.where, launch: launch.where };
}

/** The input of a read of `at`'s token: a member's, without a treasury, unless told otherwise. */
const inputOf = (
  at: Recorded,
  input: Partial<Parameters<typeof loadTradeState>[1]> = {}
): Parameters<typeof loadTradeState>[1] => ({
  programId: BENCH_PROGRAM_ADDRESS,
  number: NUMBER,
  mint: at.mint,
  pool: at.pool,
  member,
  treasury: null,
  ...input,
});

// ---------------------------------------------------------------- tests

describe("the tick arrays of a pool's range, from the pool account", () => {
  test("are the two the program recorded, for every token the record holds a pool account of", async () => {
    const accountsOf = new Map<string, string>();
    for (const vector of [
      ...record.launches,
      ...record.trades,
      ...(record.calls as Partial<Accounts>[]),
    ])
      if (vector.pool && vector.token && !accountsOf.has(vector.token))
        accountsOf.set(vector.token, vector.pool);
    expect(accountsOf.size).toBe(record.tokens.length);
    for (const [name, pool] of accountsOf) {
      const token = tokenNamed(name);
      expect(
        await findDlmmRangeTickArrays(
          address(token.pool),
          decodeDlmmPool(bytes(pool))
        )
      ).toEqual([address(token.floorTickArray), address(token.topTickArray)]);
    }
  });

  test("none for a price or a tick spacing no pool can have", async () => {
    const at = launched("launch-0");
    const header = decodeDlmmPool(at.accounts.pool.data);
    for (const wrong of [
      { ...header, initSqrtPrice: 0n },
      { ...header, initSqrtPrice: 1n << 127n },
      { ...header, tickSpacing: 0 },
      { ...header, tickSpacing: 257 },
    ])
      expect(await findDlmmRangeTickArrays(at.pool, wrong)).toBeNull();
  });
});

describe("what a trade on DLMM Pro is worked out from", () => {
  test("a member's first read: today's request, then the one with the range's two tick arrays, whose state it is; every later read one request", async () => {
    const at = launched("launch-0");
    const { world, number, launch } = await worldOf(at, {
      [WALLET]: {
        owner: SYSTEM_PROGRAM,
        lamports: 3_000_000_000n,
        data: new Uint8Array(0),
      },
      [TOKENS]: tokenAccount({
        mint: at.mint,
        owner: WALLET,
        amount: 123_456n,
      }),
      [OWN_STATE]: tokenStateOf(OTHER),
      [REFERRAL]: tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: TREASURY }),
    });
    const { reader, asked } = chain(world);
    const input = inputOf(at, { treasury: TREASURY });
    const state = await loadTradeState(reader, input);
    const member = [WALLET, TOKENS, WSOL, OWN_STATE];
    expect(asked).toEqual([
      [at.pool, number, launch, ...member, REFERRAL],
      [at.pool, number, launch, at.floor, at.top, ...member, REFERRAL],
    ]);
    expect(state).toEqual({
      venue: { amm: "dlmm", mint: at.mint, pool: at.pool },
      pool: benchOf(at)!,
      member: {
        walletLamports: 3_000_000_000n,
        holding: 123_456n,
        hasTokenAccount: true,
        hasWsolAccount: false,
        ownsToken: false,
      },
      referralAccount: REFERRAL,
    });

    // The poll, and the press: one request each, with the tick arrays.
    expect(await loadTradeState(reader, input)).toEqual(state);
    expect(asked.slice(2)).toEqual([
      [at.pool, number, launch, at.floor, at.top, ...member, REFERRAL],
    ]);
    // A visitor on the same pool: the pool, its records and its arrays.
    const visitor = await loadTradeState(reader, {
      ...input,
      member: null,
      treasury: null,
    });
    expect(asked.slice(3)).toEqual([
      [at.pool, number, launch, at.floor, at.top],
    ]);
    expect(visitor).toEqual({ ...state!, member: null, referralAccount: null });
  });

  test("a visitor's first read: the pool and the program's two records, then those and the tick arrays", async () => {
    const at = launched("launch-1");
    const { world, number, launch } = await worldOf(at);
    const { reader, asked } = chain(world);
    expect(await loadTradeState(reader, inputOf(at, { member: null }))).toEqual(
      {
        venue: { amm: "dlmm", mint: at.mint, pool: at.pool },
        pool: benchOf(at)!,
        member: null,
        referralAccount: null,
      }
    );
    expect(asked).toEqual([
      [at.pool, number, launch],
      [at.pool, number, launch, at.floor, at.top],
    ]);
  });

  test("the member's own figures are read from their places after the tick arrays: their tokens, and whether the token is theirs", async () => {
    const at = launched("launch-2");
    const { world } = await worldOf(at, {
      [WALLET]: {
        owner: SYSTEM_PROGRAM,
        lamports: 77n,
        data: new Uint8Array(0),
      },
      [TOKENS]: tokenAccount({ mint: at.mint, owner: WALLET, amount: 9n }),
      [WSOL]: tokenAccount({ mint: WSOL_MINT_ADDRESS, owner: WALLET }),
      [OWN_STATE]: tokenStateOf(at.mint),
    });
    const state = await loadTradeState(chain(world).reader, inputOf(at));
    expect(state?.member).toEqual({
      walletLamports: 77n,
      holding: 9n,
      hasTokenAccount: true,
      hasWsolAccount: true,
      ownsToken: true,
    });
  });

  test("the state is the second read's: the chain as it stood when the tick arrays were read with the pool", async () => {
    // Two moments of `life`: the pool before a buy of 1,000 lamports, and
    // after it (the next trade's before).
    const before = poolAt(record.trades[1]);
    const after = poolAt(record.trades[2]);
    expect(after.pool).toBe(before.pool);
    const first = await worldOf(before);
    const second = await worldOf(after);
    const { reader, asked } = chain(first.world, second.world);
    const state = await loadTradeState(
      reader,
      inputOf(before, { member: null })
    );
    expect(asked).toHaveLength(2);
    expect(state?.pool).toEqual(benchOf(after)!);
    expect(state?.pool.sqrtPrice).toBe(
      BigInt(record.trades[1].after!.sqrtPrice)
    );
  });

  test("a pool DLMM Pro opened (its whole range was bought): a state, marked opened", async () => {
    // The SDK's pool bought empty, with the access rule's target marked
    // reached, as DLMM Pro marks it: it trades on as before while Bench's
    // range is all that is in it (decided 2026-11-20).
    const bought = stateNamed("one-token-bought-empty");
    const at: Recorded = {
      mint: address(bought.mint),
      pool: address(bought.address),
      floor: address(bought.floorTickArrayAddress),
      top: address(bought.topTickArrayAddress),
      accounts: {
        pool: dlmm(
          changed(bytes(bought.pool), (copy) => (copy[REACHED_AT] = 1))
        ),
        floor: dlmm(bytes(bought.floorTickArray)),
        top: dlmm(bytes(bought.topTickArray)),
      },
    };
    const { world } = await worldOf(at);
    const state = await loadTradeState(chain(world).reader, inputOf(at));
    expect(state?.pool).toEqual(benchOf(at)!);
    const pool = state!.pool;
    expect(isDlmmPool(pool) && pool.opened).toBeTrue();
  });

  test("no state where the pool account isn't DLMM Pro's pool; nothing is kept of it, and nothing more is asked", async () => {
    const at = launched("launch-3");
    const notAPool: Array<TradeChainAccount | null> = [
      null,
      // Another program's, DAMM v2's among them.
      { ...at.accounts.pool, owner: OTHER },
      { ...at.accounts.pool, owner: DAMM_V2_PROGRAM_ADDRESS },
      // DLMM Pro's, but not a pool.
      at.accounts.floor,
      dlmm(at.accounts.pool.data.slice(0, 500)),
    ];
    for (const account of notAPool) {
      const { world, number, launch } = await worldOf(at, {
        [at.pool]: account,
      });
      const { reader, asked } = chain(world);
      expect(
        await loadTradeState(reader, inputOf(at, { member: null }))
      ).toBeNull();
      expect(asked).toEqual([[at.pool, number, launch]]);
    }
    // Nothing was kept: the real pool's first read is today's request.
    const { world, number, launch } = await worldOf(at);
    const { reader, asked } = chain(world);
    expect(
      await loadTradeState(reader, inputOf(at, { member: null }))
    ).not.toBeNull();
    expect(asked[0]).toEqual([at.pool, number, launch]);
  });

  test("no state where the launch record doesn't name this pool on DLMM Pro", async () => {
    const at = launched("launch-4");
    const other = launched("launch-5");
    const wrong: Array<{ pool?: Address; amm?: number; mint?: Address }> = [
      // Another pool, a real Bench pool of DLMM Pro among them.
      { pool: OTHER },
      { pool: other.pool },
      // This pool, recorded on DAMM v2: a DLMM Pro pool isn't DAMM v2's.
      { amm: AMM_DAMM_V2 },
      // An AMM this app has no code for.
      { amm: 2 },
      // Another token's record.
      { mint: other.mint },
    ];
    for (const fields of wrong) {
      const { world, number, launch } = await worldOf(at, {}, fields);
      const { reader, asked } = chain(world);
      expect(await loadTradeState(reader, inputOf(at))).toBeNull();
      expect(asked).toHaveLength(1);
      expect(asked[0].slice(0, 3)).toEqual([at.pool, number, launch]);
    }
    // A route that names another token's number, or a number with no token.
    const { world } = await worldOf(at);
    expect(
      await loadTradeState(
        chain(world).reader,
        inputOf(at, { number: NUMBER + 1 })
      )
    ).toBeNull();
  });

  test("no state where the launch record names another pool, another token or an AMM byte the program never writes", async () => {
    const at = launched("launch-4");
    const other = launched("launch-5");
    const wrong: Array<{ pool?: Address; amm?: number; mint?: Address }> = [
      // Another pool, a real Bench pool of DLMM Pro among them.
      { pool: OTHER },
      { pool: other.pool },
      // An AMM this app has no code for.
      { amm: 2 },
      { amm: 255 },
      // Another token's record.
      { mint: other.mint },
    ];
    for (const fields of wrong) {
      const { world, number, launch } = await worldOf(at, {}, fields);
      const { reader, asked } = chain(world);
      expect(await loadTradeState(reader, inputOf(at))).toBeNull();
      // Refused on the first request: the tick arrays aren't asked for.
      expect(asked).toHaveLength(1);
      expect(asked[0].slice(0, 3)).toEqual([at.pool, number, launch]);
    }
    // A route that names another token's number, or a number with no token.
    const { world } = await worldOf(at);
    expect(
      await loadTradeState(
        chain(world).reader,
        inputOf(at, { number: NUMBER + 1 })
      )
    ).toBeNull();
  });

  test("the recorded empty pool, that a pull left with nothing in it: no state, today's request and the one with the tick arrays, and later one", async () => {
    const at = poolAt(record.pulls[10]);
    expect(record.pulls[10].note).toBe("an empty pool");
    expect(
      inspectBenchPool({
        address: at.pool,
        mint: at.mint,
        pool: at.accounts.pool,
        floorTickArray: at.accounts.floor,
        topTickArray: at.accounts.top,
      }).pool
    ).toBeNull();
    const { world, number, launch } = await worldOf(at);
    const { reader, asked } = chain(world);
    const input = inputOf(at, { member: null });
    expect(await loadTradeState(reader, input)).toBeNull();
    expect(await loadTradeState(reader, input)).toBeNull();
    expect(asked).toEqual([
      [at.pool, number, launch],
      [at.pool, number, launch, at.floor, at.top],
      [at.pool, number, launch, at.floor, at.top],
    ]);
  });

  test("no state where the tick arrays aren't the range's as the pool says, or its swaps are off", async () => {
    const at = launched("launch-6");
    const other = launched("launch-7");
    const broken: World[] = [
      // Missing, swapped, another pool's.
      { [at.top]: null },
      { [at.floor]: at.accounts.top, [at.top]: at.accounts.floor },
      { [at.floor]: other.accounts.floor, [at.top]: other.accounts.top },
      // DLMM Pro switched its swaps off.
      {
        [at.pool]: dlmm(
          changed(at.accounts.pool.data, (copy) => (copy[STATUS_AT] = 1))
        ),
      },
    ];
    for (const more of broken) {
      const { world } = await worldOf(at, more);
      expect(
        await loadTradeState(chain(world).reader, inputOf(at, { member: null }))
      ).toBeNull();
    }
    // With the accounts as they are: a state.
    const { world } = await worldOf(at);
    expect(
      await loadTradeState(chain(world).reader, inputOf(at, { member: null }))
    ).not.toBeNull();
  });

  test("the tick arrays are kept per pool: another pool of the same token is read with its own", async () => {
    // `launch-8`, and beside it a second DLMM Pro pool of the same token,
    // made from `launch-7`'s pool with the token put in as token X. The
    // launch record names the first, and later the second.
    const first = launched("launch-8");
    const other = launched("launch-7");
    const second: Recorded = {
      ...other,
      mint: first.mint,
      accounts: {
        ...other.accounts,
        pool: dlmm(
          changed(other.accounts.pool.data, (copy) =>
            copy.set(getAddressEncoder().encode(first.mint), TOKEN_X_AT)
          )
        ),
      },
    };
    expect(second.pool).not.toBe(first.pool);
    const one = await worldOf(first);
    expect(
      await loadTradeState(chain(one.world).reader, inputOf(first))
    ).not.toBeNull();

    const two = await worldOf(second);
    const { reader, asked } = chain(two.world);
    const state = await loadTradeState(
      reader,
      inputOf(second, { member: null })
    );
    expect(asked).toEqual([
      [second.pool, two.number, two.launch],
      [second.pool, two.number, two.launch, second.floor, second.top],
    ]);
    expect(state?.venue).toEqual({
      amm: "dlmm",
      mint: first.mint,
      pool: second.pool,
    });
    const pool = state!.pool;
    expect(isDlmmPool(pool) && pool.address).toBe(second.pool);
  });

  test("an answer that doesn't line up with the question is no answer, on the second read too", async () => {
    const at = launched("launch-5");
    const { world } = await worldOf(at);
    let reads = 0;
    const short: TradeChainReader = {
      ...chain(world).reader,
      async accounts(addresses) {
        reads += 1;
        const all = addresses.map((where) => world[where] ?? null);
        return reads === 1 ? all : all.slice(1);
      },
    };
    await expect(
      loadTradeState(short, inputOf(at, { member: null }))
    ).rejects.toThrow("don't match");
    expect(reads).toBe(2);
  });
});
