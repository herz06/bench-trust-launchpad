/**
 * The read-backs of scripts/pull-devnet.ts for DLMM Pro tokens
 * (dlmm-devnet-pull.ts) against pulls and claims the real programs made:
 * the pools, tick arrays and positions as they stood just before eleven
 * pulls and five claims of Bench's program on mainnet's DLMM Pro, with what
 * the pool's SOL account paid out and where the price ended
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json). The balances
 * around them (wallets, vaults, Bench's accounts) are built here to agree
 * with what was recorded. Every check holds for each recorded pull and
 * claim, and each fails on a state wrong in its own way. No network:
 *   bun test --conditions=react-server scripts/lib/dlmm-devnet-pull.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  generateKeyPairSigner,
  getBase64Encoder,
} from "@solana/kit";
import dlmmInterface from "../../anchor/idls/dlmm_pro.json";
import vectors from "../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import type {
  FeesClaimedEvent,
  FeesCollectedEvent,
  PulledEvent,
} from "../../app/generated/bench";
import { DLMM_POOL_HEADER_SIZE } from "../../app/lib/dlmm/accounts";
import {
  findDlmmNftAccountAddress,
  findDlmmPositionAddress,
} from "../../app/lib/dlmm/addresses";
import { dlmmFeesOf } from "../../app/lib/dlmm/fee-read";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../../app/lib/dlmm/program";
import { sqrtPriceAtTick } from "../../app/lib/dlmm/ticks";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../../app/lib/launch-addresses";
import { failedNames } from "./dlmm-devnet";
import type { AccountData } from "./dlmm-devnet-launch";
import {
  customErrorAt,
  dlmmClaimChecks,
  dlmmCollectChecks,
  dlmmMarketOf,
  dlmmPriceLine,
  dlmmPullChecks,
  getOutsidePositionInstruction,
  OPEN_POSITION_ACCOUNTS,
  OPEN_POSITION_DISCRIMINATOR,
  outsideRefusalChecks,
  payerGainOfPull,
  tokenOnlyLiquidity,
  type DlmmMarketInput,
  type DlmmPullInput,
  type FeeSnapshot,
} from "./dlmm-devnet-pull";

const SOL = 1_000_000_000n;
const TEMPLATE = {
  floorTick: vectors.template.floorTick,
  topTick: vectors.template.topTick,
  tickSpacing: vectors.template.tickSpacing,
  floorSqrtPrice: BigInt(vectors.template.floorSqrtPrice),
  topSqrtPrice: BigInt(vectors.template.topSqrtPrice),
  orderLamports: BigInt(vectors.template.orderLamports),
  orderSaleTokens: BigInt(vectors.template.orderSaleTokens),
};
/** The rents the surfnet charges, as devnet and mainnet do: a wallet's minimum and a token account's (tests/dlmm-e2e/pull.e2e.test.ts reads the same). */
const WALLET_RENT = 890_880n;
const TOKEN_ACCOUNT_RENT = 2_039_280n;
/** The pull's network fee: three signatures (app/lib/pull/transactions.ts). */
const PULL_FEE = 15_000n;

const bytes = (base64: string) =>
  new Uint8Array(getBase64Encoder().encode(base64));
const dlmm = (data: Uint8Array): AccountData => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  data,
});
const OTHER = address("11111111111111111111111111111112");

type Accounts = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
  position: string;
};
type Standing = { sqrtPrice: string; tickCurrent: number; liquidity: string };
type Pull = Accounts & {
  note: string;
  before: Standing;
  after: Standing;
  vaultTokens: string;
  vaultTokensAfter: string;
  orderLamports: string;
  orderSaleTokens: string;
  liquidityLamports: string;
  feesLamports: string;
  tokensSold: string;
};
type Claim = Accounts & {
  note: string;
  before: Standing;
  landed: boolean;
  feesLamports: string;
};
const pulls = vectors.pulls as Pull[];
const claims = vectors.claims as Claim[];

const tokenNamed = (name: string) => {
  const found = vectors.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`no token ${name}`);
  return found;
};

/** What the market reads of a recorded pool. */
function marketInput(vector: Accounts, vaultTokens: bigint): DlmmMarketInput {
  const token = tokenNamed(vector.token);
  return {
    mint: address(token.mint),
    record: { pool: address(token.pool), ...TEMPLATE },
    pool: dlmm(bytes(vector.pool)),
    floorTickArray: dlmm(bytes(vector.floorTickArray)),
    topTickArray: dlmm(bytes(vector.topTickArray)),
    position: dlmm(bytes(vector.position)),
    vaultTokens,
  };
}

/** The fees a recorded position holds, as the owner's page reads them (app/lib/dlmm/fee-read.ts). */
function feesOf(vector: Accounts): bigint {
  const token = tokenNamed(vector.token);
  const read = dlmmFeesOf({
    address: address(token.pool),
    mint: address(token.mint),
    bench: {
      tokenState: address(token.tokenState),
      reserveX: address(token.reserveX),
      reserveY: address(token.reserveY),
    },
    pool: dlmm(bytes(vector.pool)),
    floorTickArray: dlmm(bytes(vector.floorTickArray)),
    topTickArray: dlmm(bytes(vector.topTickArray)),
    position: dlmm(bytes(vector.position)),
  });
  if (!read || read.opened) throw new Error("no fees to read");
  return read.lamports;
}

// ---------------------------------------------------------------- what the page shows

describe("what the owner's page shows of a recorded pool", () => {
  for (const [index, pull] of pulls.entries())
    test(`pulls[${index}] ${pull.token}: 'trusted with' is what the pull took out of the pool, besides the fees (${pull.note})`, () => {
      const market = dlmmMarketOf(marketInput(pull, BigInt(pull.vaultTokens)));
      expect(market.trustedWith).toBe(BigInt(pull.liquidityLamports));
      expect(market.sqrtPrice).toBe(BigInt(pull.before.sqrtPrice));
      expect(market.tickCurrent).toBe(pull.before.tickCurrent);
    });

  test("a pool Meteora paused, or DLMM Pro opened, shows 0: no pull goes through", () => {
    const pull = pulls[0];
    const status = (value: number) =>
      dlmmMarketOf({
        ...marketInput(pull, BigInt(pull.vaultTokens)),
        pool: (() => {
          const data = bytes(pull.pool);
          new DataView(data.buffer).setUint16(566, value, true);
          return dlmm(data);
        })(),
      });
    // Adding switched off: the pool still reads as Bench's, its pull refused.
    expect(status(2)).toMatchObject({ paused: true, trustedWith: 0n });
    expect(status(1).trustedWith).toBe(0n);
    const opened = bytes(pull.pool);
    opened[DLMM_POOL_HEADER_SIZE + 113] = 1;
    expect(
      dlmmMarketOf({
        ...marketInput(pull, BigInt(pull.vaultTokens)),
        pool: dlmm(opened),
      })
    ).toMatchObject({ opened: true, trustedWith: 0n });
  });

  test("where the price stands, against the floor", () => {
    const record = { ...TEMPLATE };
    expect(
      dlmmPriceLine(
        { sqrtPrice: TEMPLATE.floorSqrtPrice, tickCurrent: TEMPLATE.floorTick },
        record
      )
    ).toBe("on the floor");
    expect(
      dlmmPriceLine(
        {
          sqrtPrice: TEMPLATE.floorSqrtPrice,
          tickCurrent: TEMPLATE.floorTick - 1,
        },
        record
      )
    ).toBe("on the floor, its tick crossed");
    expect(
      dlmmPriceLine(
        { sqrtPrice: TEMPLATE.floorSqrtPrice * 2n, tickCurrent: 0 },
        record
      )
    ).toBe("4 times the floor's price");
  });

  test("one unit of liquidity holds 14 base units at Bench's floor: fewer make none", () => {
    expect(
      tokenOnlyLiquidity(14n, TEMPLATE.floorSqrtPrice, TEMPLATE.topSqrtPrice)
    ).toBe(0n);
    expect(
      tokenOnlyLiquidity(15n, TEMPLATE.floorSqrtPrice, TEMPLATE.topSqrtPrice)
    ).toBe(1n);
  });
});

// ---------------------------------------------------------------- the pull

const MINT = (pull: Pull) => address(tokenNamed(pull.token).mint);
const OWNER = (pull: Pull) => address(tokenNamed(pull.token).owner);
/** What waited for the owner in the token's SOL vault before each pull. */
const WAITING = 1_234_567n;

/** A recorded pull as the script reads it: the page before, the chain before and after, its event. */
function pullInput(index: number): DlmmPullInput {
  const pull = pulls[index];
  const vault = BigInt(pull.vaultTokens);
  const vaultAfter = BigInt(pull.vaultTokensAfter);
  const market = dlmmMarketOf(marketInput(pull, vault));
  const fees = BigInt(pull.feesLamports);
  const bench = fees / 2n;
  const shown = {
    trustedWith: market.trustedWith,
    fees,
    bench,
    owner: fees - bench + WAITING,
  };
  const sold = BigInt(pull.tokensSold);
  const restart = sold > 0n ? BigInt(pull.after.liquidity) : 0n;
  const paid = shown.trustedWith + shown.owner;
  const before = {
    sqrtPrice: market.sqrtPrice,
    tickCurrent: market.tickCurrent,
    rangeLiquidity: market.rangeLiquidity,
    positionLiquidity: market.positionLiquidity,
    vaultTokens: vault,
    reserveXTokens: 5n * 10n ** 12n,
    reserveYLamports: 10n ** 16n,
    owner: WALLET_RENT + PULL_FEE,
    payer: 50n * SOL,
    benchFees: 3n * SOL,
    saleVault: WALLET_RENT + WAITING,
    wsolLying: 0n,
    orderLying: [0n, 0n, 0n] as const,
    pulls: 3,
    counter: 7n,
  };
  const event: PulledEvent = {
    mint: MINT(pull),
    owner: OWNER(pull),
    pulls: 4,
    paid,
    kept: 0n,
    feesClaimed: fees,
    benchFees: bench,
    tokensSold: sold,
    restartLiquidity: restart,
    restartPending: false,
  };
  return {
    mint: MINT(pull),
    owner: OWNER(pull),
    record: TEMPLATE,
    shown,
    before,
    after: {
      ...before,
      sqrtPrice: BigInt(pull.after.sqrtPrice),
      tickCurrent: pull.after.tickCurrent,
      // Where the pull put nothing back, the range is as it was.
      rangeLiquidity:
        shown.trustedWith === 0n ? market.rangeLiquidity : restart,
      positionLiquidity:
        shown.trustedWith === 0n ? market.positionLiquidity : restart,
      vaultTokens: vaultAfter,
      reserveXTokens: before.reserveXTokens + vault - vaultAfter,
      reserveYLamports:
        before.reserveYLamports - BigInt(pull.liquidityLamports) - fees,
      owner: before.owner + paid - PULL_FEE,
      benchFees: before.benchFees + bench,
      saleVault: WALLET_RENT,
      pulls: 4,
      counter: 8n,
      wsolExists: false,
    },
    event,
    fee: PULL_FEE,
    tip: 0n,
    rents: { wallet: WALLET_RENT, tokenAccount: TOKEN_ACCOUNT_RENT },
  };
}

const P_EVENT =
  "the pull's event, from the program's call to itself, names this token, its owner and the next pull number, no restart owed";
const P_PAID_OUT =
  "the pool paid out exactly what 'trusted with' said before the pull, besides the fees the pull claimed";
const P_FEES = "the fees the pull claimed are the ones the owner's page read";
const P_OWNER =
  "the owner received exactly what the page showed: 'trusted with', their half of the fees and what waited, less the fee and the tip they paid";
const P_BENCH =
  "Bench's fee account gained Bench's half of the claimed fees, rounded down";
const P_PAYER =
  "Bench's payer ends with what it had, or higher by exactly what others had sent to the addresses whose rent it lends";
const P_ORDER_CLOSED = "the temporary order's three accounts are closed again";
const P_ORDER_NONE =
  "no order was made: the order's three addresses are as they were";
const P_WSOL = "the wrapped-SOL account of the pull is gone again";
const P_SALE_VAULT =
  "the token's SOL vault holds its rent and what was kept, nothing more";
const P_TOKENS = "no token left Bench's vault and the pool together";
const P_FLOOR_PATH =
  "on the floor already, or dust: the pull only claimed and paid, and the pool is as it was";
const P_FLOOR = "the price ends exactly on the floor, on the floor's own tick";
const P_SALE = "the pull's own sale sold at most the template's sale";
const P_BACK =
  "the vault's tokens are back in the position: the range and the position hold the restart's liquidity, what stays in the vault makes none";
const P_EMPTIED =
  "nothing left to sell: everything out, no sale, the position empty";
const P_COUNTED =
  "the record counts the pull, and the pull keys' counter moved by one";

/** The checks that fail on the recorded pull `index` once `change` made its read wrong. */
const failing = (
  index: number,
  change: (input: DlmmPullInput) => DlmmPullInput
) => failedNames(dlmmPullChecks(change(pullInput(index))));

/** The recorded pulls that read as a Bench pool before (all but the pool a pull emptied). */
const BENCH_PULLS = pulls
  .map((pull, index) => ({ pull, index }))
  .filter(({ pull }) => pull.note !== "an empty pool");

describe("every recorded pull reads back", () => {
  for (const { pull, index } of BENCH_PULLS)
    test(`pulls[${index}] ${pull.token}: ${pull.note}`, () => {
      const checks = dlmmPullChecks(pullInput(index));
      expect(failedNames(checks)).toEqual([]);
      const names = checks.map(({ name }) => name);
      // The way the pull had to go, from what the page showed.
      if (pullInput(index).shown.trustedWith === 0n)
        expect(names).toContain(P_FLOOR_PATH);
      else expect(names).toEqual(expect.arrayContaining([P_FLOOR, P_BACK]));
    });

  test("the record holds both ways: pulls that took the position, and pulls on the floor right after one", () => {
    const took = BENCH_PULLS.filter(
      ({ index }) => pullInput(index).shown.trustedWith > 0n
    );
    expect(took.length).toBeGreaterThanOrEqual(5);
    // pulls[1]: the second pull right away, on the floor.
    expect(pulls[1].note).toMatch(/at once again/);
    expect(pullInput(1).shown.trustedWith).toBe(0n);
  });
});

describe("each pull check fails on its own wrong state", () => {
  test("no event, another owner, or a pull number that isn't the next", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        event: { ...input.event!, owner: OTHER },
      }))
    ).toEqual([P_EVENT]);
    expect(
      failing(0, (input) => ({
        ...input,
        event: { ...input.event!, pulls: 3 },
      }))
    ).toEqual([P_EVENT]);
    expect(failing(0, (input) => ({ ...input, event: null }))).toContain(
      P_EVENT
    );
  });

  test("the pool paid out a lamport more than 'trusted with'", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: {
          ...input.after,
          reserveYLamports: input.after.reserveYLamports - 1n,
        },
      }))
    ).toEqual([P_PAID_OUT]);
  });

  test("fees claimed that aren't the ones the page read", () => {
    expect(
      failing(4, (input) => ({
        ...input,
        shown: { ...input.shown, fees: input.shown.fees + 1n },
      }))
    ).toEqual([P_FEES]);
  });

  test("the owner a lamport short, or something kept in the vault", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: { ...input.after, owner: input.after.owner - 1n },
      }))
    ).toEqual([P_OWNER]);
    expect(
      failing(0, (input) => ({
        ...input,
        event: {
          ...input.event!,
          paid: input.event!.paid - 1n,
          kept: 1n,
        },
        after: {
          ...input.after,
          owner: input.after.owner - 1n,
          saleVault: input.after.saleVault + 1n,
        },
      }))
    ).toEqual([P_OWNER]);
  });

  test("Bench's half off by a lamport", () => {
    expect(
      failing(4, (input) => ({
        ...input,
        after: { ...input.after, benchFees: input.after.benchFees + 1n },
      }))
    ).toEqual([P_BENCH]);
  });

  test("Bench's payer a lamport up or down", () => {
    for (const off of [1n, -1n])
      expect(
        failing(0, (input) => ({
          ...input,
          after: { ...input.after, payer: input.after.payer + off },
        }))
      ).toEqual([P_PAYER]);
  });

  test("lamports sent ahead to the four addresses: with an order the payer gains them all; without one only the wrapped-SOL account's", () => {
    const gifts: readonly [bigint, bigint, bigint] = [
      WALLET_RENT,
      WALLET_RENT + 1_000n,
      SOL / 5n,
    ];
    const withOrder = (input: DlmmPullInput, payerGain: bigint) => ({
      ...input,
      before: { ...input.before, wsolLying: WALLET_RENT, orderLying: gifts },
      after: {
        ...input.after,
        payer: input.after.payer + payerGain,
        orderLying: [0n, 0n, 0n] as const,
      },
    });
    const all = WALLET_RENT + WALLET_RENT + WALLET_RENT + 1_000n + SOL / 5n;
    expect(failing(0, (input) => withOrder(input, all))).toEqual([]);
    // The planted defect "the payer rule without the gift".
    expect(failing(0, (input) => withOrder(input, 0n))).toEqual([P_PAYER]);

    // On the floor no order is made: the order's gifts stay where they were
    // sent, and the wrapped-SOL account's gift above its rent is the owner's.
    const onFloor = (
      input: DlmmPullInput,
      payerGain: bigint,
      kept = gifts
    ) => ({
      ...input,
      before: {
        ...input.before,
        wsolLying: TOKEN_ACCOUNT_RENT + 5_000n,
        orderLying: gifts,
      },
      event: { ...input.event!, paid: input.event!.paid + 5_000n },
      after: {
        ...input.after,
        payer: input.after.payer + payerGain,
        owner: input.after.owner + 5_000n,
        orderLying: kept,
      },
    });
    expect(failing(1, (input) => onFloor(input, TOKEN_ACCOUNT_RENT))).toEqual(
      []
    );
    expect(
      failing(1, (input) => onFloor(input, TOKEN_ACCOUNT_RENT, [0n, 0n, 0n]))
    ).toEqual([P_ORDER_NONE]);
    expect(
      failing(1, (input) =>
        onFloor(input, TOKEN_ACCOUNT_RENT + all - WALLET_RENT)
      )
    ).toEqual([P_PAYER]);
  });

  test("the order's accounts left behind after an order", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: { ...input.after, orderLying: [0n, 0n, 1n] as const },
      }))
    ).toEqual([P_ORDER_CLOSED]);
  });

  test("the wrapped-SOL account still there, or more in the SOL vault than its rent", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: { ...input.after, wsolExists: true },
      }))
    ).toEqual([P_WSOL]);
    expect(
      failing(0, (input) => ({
        ...input,
        after: { ...input.after, saleVault: input.after.saleVault + 1n },
      }))
    ).toEqual([P_SALE_VAULT]);
  });

  test("a token gone from Bench's vault and the pool together", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: {
          ...input.after,
          reserveXTokens: input.after.reserveXTokens - 1n,
        },
      }))
    ).toEqual([P_TOKENS]);
  });

  test("the floor off by one tick spacing, or its tick crossed: not where a pull ends", () => {
    const above = TEMPLATE.floorTick + TEMPLATE.tickSpacing;
    expect(
      failing(0, (input) => ({
        ...input,
        after: {
          ...input.after,
          sqrtPrice: sqrtPriceAtTick(above),
          tickCurrent: above,
        },
      }))
    ).toEqual([P_FLOOR]);
    expect(
      failing(0, (input) => ({
        ...input,
        after: { ...input.after, tickCurrent: TEMPLATE.floorTick - 1 },
      }))
    ).toEqual([P_FLOOR]);
  });

  test("a sale larger than the template's", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        event: {
          ...input.event!,
          tokensSold: TEMPLATE.orderSaleTokens + 1n,
        },
      }))
    ).toEqual([P_SALE]);
  });

  test("the vault's tokens not back in the position", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: {
          ...input.after,
          positionLiquidity: input.after.positionLiquidity - 1n,
        },
      }))
    ).toEqual([P_BACK]);
    expect(
      failing(0, (input) => ({
        ...input,
        after: {
          ...input.after,
          vaultTokens: 15n,
          reserveXTokens:
            input.before.reserveXTokens + input.before.vaultTokens - 15n,
        },
      }))
    ).toEqual([P_BACK]);
  });

  test("the second pull right away: on the floor it only pays, and a pool that moved, or a sale, is wrong there", () => {
    expect(
      failing(1, (input) => ({
        ...input,
        after: { ...input.after, sqrtPrice: input.after.sqrtPrice + 1n },
      }))
    ).toEqual([P_FLOOR_PATH]);
    expect(
      failing(1, (input) => ({
        ...input,
        after: { ...input.after, positionLiquidity: 0n },
      }))
    ).toEqual([P_FLOOR_PATH]);
    expect(
      failing(1, (input) => ({
        ...input,
        event: { ...input.event!, tokensSold: 1n },
      }))
    ).toEqual([P_FLOOR_PATH]);
  });

  test("taken with nothing to sell: everything out and the position empty", () => {
    const nothingToSell = (input: DlmmPullInput): DlmmPullInput => ({
      ...input,
      event: { ...input.event!, tokensSold: 0n, restartLiquidity: 0n },
      after: { ...input.after, rangeLiquidity: 0n, positionLiquidity: 0n },
    });
    expect(failing(0, nothingToSell)).toEqual([]);
    expect(
      failing(0, (input) => {
        const changed = nothingToSell(input);
        return {
          ...changed,
          after: { ...changed.after, positionLiquidity: 1n },
        };
      })
    ).toEqual([P_EMPTIED]);
  });

  test("the record or the pull keys' counter not moved", () => {
    expect(
      failing(0, (input) => ({
        ...input,
        after: { ...input.after, counter: 7n },
      }))
    ).toEqual([P_COUNTED]);
  });

  test("the payer's gain, as the relay measured it (run 3, against mainnet's DLMM Pro)", () => {
    expect(
      payerGainOfPull({
        wsolLying: WALLET_RENT,
        tokenAccountRent: TOKEN_ACCOUNT_RENT,
        orderLying: [WALLET_RENT, WALLET_RENT + 1_000n, SOL / 5n],
        orderMade: true,
      })
    ).toBe(WALLET_RENT * 3n + 1_000n + SOL / 5n);
    expect(
      payerGainOfPull({
        wsolLying: TOKEN_ACCOUNT_RENT + 5_000n,
        tokenAccountRent: TOKEN_ACCOUNT_RENT,
        orderLying: [WALLET_RENT, 0n, WALLET_RENT],
        orderMade: false,
      })
    ).toBe(TOKEN_ACCOUNT_RENT);
  });
});

// ---------------------------------------------------------------- the claim and the collection

/** A recorded claim's snapshot before it, and the state a claim or a collection leaves. */
function feeSnapshots(index: number, waiting: bigint) {
  const claim = claims[index];
  const fees = feesOf(claim);
  const bench = fees / 2n;
  const market = dlmmMarketOf(marketInput(claim, 13n));
  const before: FeeSnapshot = {
    fees: { fees, bench, waiting, owner: fees - bench + waiting },
    sqrtPrice: market.sqrtPrice,
    rangeLiquidity: market.rangeLiquidity,
    positionLiquidity: market.positionLiquidity,
    vaultTokens: 13n,
    reserveYLamports: 10n ** 15n,
    owner: 2n * SOL,
    payer: 50n * SOL,
    benchFees: 3n * SOL,
  };
  return { claim, fees, bench, before };
}

const LANDED_CLAIMS = claims
  .map((claim, index) => ({ claim, index }))
  .filter(({ claim }) => claim.landed);

describe("fee claims as the real program paid them", () => {
  for (const { claim, index } of claims.map((claim, index) => ({
    claim,
    index,
  })))
    test(`claims[${index}]: the page reads the fees DLMM Pro paid (${claim.note})`, () => {
      expect(feesOf(claim)).toBe(BigInt(claim.feesLamports));
    });
});

/** The owner's claim of the recorded claim `index`, read back. */
function claimInput(index: number) {
  const { claim, fees, bench, before } = feeSnapshots(index, WAITING);
  const after: FeeSnapshot = {
    ...before,
    fees: { fees: 0n, bench: 0n, waiting: 0n, owner: 0n },
    reserveYLamports: before.reserveYLamports - fees,
    owner: before.owner + before.fees.owner,
    payer: before.payer - 10_000n,
    benchFees: before.benchFees + bench,
  };
  const event: FeesClaimedEvent = {
    mint: address(tokenNamed(claim.token).mint),
    owner: address(tokenNamed(claim.token).owner),
    feesClaimed: fees,
    benchFees: bench,
    paid: before.fees.owner,
  };
  return {
    mint: event.mint,
    owner: event.owner,
    before,
    after,
    told: { owner: before.fees.owner, bench },
    event,
    ahead: { toPayer: 0n, toOwner: 0n },
    fee: 10_000n,
  };
}

/** Bench's collection of the recorded claim `index`'s fees, read back. */
function collectInput(index: number) {
  const { claim, fees, bench, before } = feeSnapshots(index, WAITING);
  const after: FeeSnapshot = {
    ...before,
    fees: {
      fees: 0n,
      bench: 0n,
      waiting: WAITING + fees - bench,
      owner: WAITING + fees - bench,
    },
    reserveYLamports: before.reserveYLamports - fees,
    payer: before.payer - 25_000n,
    benchFees: before.benchFees + bench,
  };
  const event: FeesCollectedEvent = {
    mint: address(tokenNamed(claim.token).mint),
    feesClaimed: fees,
    benchFees: bench,
    kept: fees - bench,
  };
  return {
    mint: event.mint,
    before,
    after,
    event,
    ahead: { toPayer: 0n, toOwner: 0n },
    fee: 25_000n,
  };
}

const C_TOLD = "Bench told the owner what the claim would pay";
const C_EVENT = "the program's event, from its call to itself, says the same";
const C_OWNER = "the owner's wallet gained exactly what their page showed";
const C_BENCH =
  "Bench's fee account gained Bench's half of the position's fees";
const C_WAITING = "nothing waits in the token's SOL vault any more";
const C_UNMOVED =
  "the price, the range's liquidity and the position's didn't move";
const C_VAULT = "no token moved in or out of the program's vault";
const C_PAID_OUT = "the pool paid out exactly the position's fees";
const C_LEFT = "nothing is left unclaimed in the position";
const C_PAYER = "Bench's payer paid the fee for two signatures, nothing else";

describe("the owner's claim reads back", () => {
  for (const { claim, index } of LANDED_CLAIMS)
    test(`claims[${index}]: ${claim.note}`, () => {
      expect(failedNames(dlmmClaimChecks(claimInput(index)))).toEqual([]);
    });

  test("each check fails on its own wrong state", () => {
    const failed = (
      change: (
        input: ReturnType<typeof claimInput>
      ) => ReturnType<typeof claimInput>
    ) => failedNames(dlmmClaimChecks(change(claimInput(0))));
    expect(
      failed((input) => ({ ...input, told: { ...input.told, owner: 1n } }))
    ).toEqual([C_TOLD]);
    expect(
      failed((input) => ({ ...input, event: { ...input.event, paid: 1n } }))
    ).toEqual([C_EVENT]);
    expect(failed((input) => ({ ...input, event: null as never }))).toEqual([
      C_EVENT,
    ]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, owner: input.after.owner + 1n },
      }))
    ).toEqual([C_OWNER]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, benchFees: input.after.benchFees - 1n },
      }))
    ).toEqual([C_BENCH]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, fees: { ...input.after.fees, waiting: 1n } },
      }))
    ).toEqual([C_WAITING]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, sqrtPrice: input.after.sqrtPrice + 1n },
      }))
    ).toEqual([C_UNMOVED]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, vaultTokens: 12n },
      }))
    ).toEqual([C_VAULT]);
    expect(
      failed((input) => ({
        ...input,
        after: {
          ...input.after,
          reserveYLamports: input.after.reserveYLamports + 1n,
        },
      }))
    ).toEqual([C_PAID_OUT]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, fees: { ...input.after.fees, fees: 1n } },
      }))
    ).toEqual([C_LEFT]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, payer: input.after.payer - 1n },
      }))
    ).toEqual([C_PAYER]);
  });

  test("lamports sent ahead to the wrapped-SOL address: the rent's worth to the payer, the rest to the owner", () => {
    const input = claimInput(1);
    const ahead = { toPayer: TOKEN_ACCOUNT_RENT, toOwner: 7_000n };
    expect(
      failedNames(
        dlmmClaimChecks({
          ...input,
          ahead,
          event: { ...input.event, paid: input.event.paid + 7_000n },
          after: {
            ...input.after,
            owner: input.after.owner + 7_000n,
            payer: input.after.payer + TOKEN_ACCOUNT_RENT,
          },
        })
      )
    ).toEqual([]);
  });
});

describe("Bench's collection reads back", () => {
  for (const { claim, index } of LANDED_CLAIMS)
    test(`the fees of claims[${index}]: ${claim.note}`, () => {
      expect(failedNames(dlmmCollectChecks(collectInput(index)))).toEqual([]);
    });

  test("each check fails on its own wrong state", () => {
    const failed = (
      change: (
        input: ReturnType<typeof collectInput>
      ) => ReturnType<typeof collectInput>
    ) => failedNames(dlmmCollectChecks(change(collectInput(2))));
    expect(
      failed((input) => ({ ...input, event: { ...input.event, kept: 1n } }))
    ).toEqual([
      "the program's event, from its call to itself, says what was collected",
    ]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, benchFees: input.after.benchFees + 1n },
      }))
    ).toEqual([
      "Bench's fee account gained Bench's half of the position's fees",
    ]);
    expect(
      failed((input) => ({
        ...input,
        after: {
          ...input.after,
          fees: { ...input.after.fees, waiting: input.after.fees.waiting - 1n },
        },
      }))
    ).toEqual([
      "the owner's half waits in the token's SOL vault",
      "a claim would now pay the owner what waits",
    ]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, owner: input.after.owner + 1n },
      }))
    ).toEqual(["the owner's wallet didn't move"]);
    expect(
      failed((input) => ({
        ...input,
        after: { ...input.after, payer: input.after.payer - 1n },
      }))
    ).toEqual(["Bench's payer paid the collection's fee, nothing else"]);
  });
});

// ---------------------------------------------------------------- a stranger's position

describe("a stranger's position in the pool", () => {
  test("open_position as written out for the scripts is the interface file's: its discriminator, its accounts and their roles", () => {
    const open = (
      dlmmInterface as unknown as {
        instructions: {
          name: string;
          discriminator: number[];
          accounts: { name: string; writable?: boolean; signer?: boolean }[];
        }[];
      }
    ).instructions.find(({ name }) => name === "open_position")!;
    expect([...OPEN_POSITION_DISCRIMINATOR]).toEqual(open.discriminator);
    expect(OPEN_POSITION_ACCOUNTS).toEqual(
      open.accounts.map(({ name, writable, signer }) => ({
        name,
        writable: writable === true,
        signer: signer === true,
      }))
    );
  });

  test("DLMM Pro's open_position over the program's range: the interface file's accounts and roles, then the range's tick arrays", async () => {
    const token = tokenNamed("life");
    const owner = await generateKeyPairSigner();
    const nftMint = await generateKeyPairSigner();
    const instruction = await getOutsidePositionInstruction({
      pool: address(token.pool),
      owner,
      nftMint,
      floorTick: TEMPLATE.floorTick,
      topTick: TEMPLATE.topTick,
      tickArrayLower: address(token.floorTickArray),
      tickArrayUpper: address(token.topTickArray),
    });
    const open = (
      dlmmInterface as unknown as {
        instructions: { name: string; discriminator: number[] }[];
      }
    ).instructions.find(({ name }) => name === "open_position")!;
    expect(instruction.programAddress).toBe(DLMM_PRO_PROGRAM_ADDRESS);
    const data = instruction.data!;
    expect([...data.slice(0, 8)]).toEqual(open.discriminator);
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    expect([
      view.getUint32(8, true),
      view.getInt32(12, true),
      view.getInt32(16, true),
      data.length,
    ]).toEqual([1, TEMPLATE.floorTick, TEMPLATE.topTick, 20]);
    expect(
      instruction.accounts!.map(({ address: at, role }) => [at, role])
    ).toEqual([
      [address(token.pool), AccountRole.READONLY],
      [DLMM_POOL_AUTHORITY_ADDRESS, AccountRole.READONLY],
      [nftMint.address, AccountRole.WRITABLE_SIGNER],
      [
        await findDlmmNftAccountAddress({
          nftMint: nftMint.address,
          owner: owner.address,
        }),
        AccountRole.WRITABLE,
      ],
      [await findDlmmPositionAddress(nftMint.address), AccountRole.WRITABLE],
      [owner.address, AccountRole.READONLY],
      [owner.address, AccountRole.WRITABLE_SIGNER],
      [TOKEN_2022_PROGRAM_ADDRESS, AccountRole.READONLY],
      [address("11111111111111111111111111111111"), AccountRole.READONLY],
      [
        address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"),
        AccountRole.READONLY,
      ],
      [DLMM_EVENT_AUTHORITY_ADDRESS, AccountRole.READONLY],
      [DLMM_PRO_PROGRAM_ADDRESS, AccountRole.READONLY],
      [address(token.floorTickArray), AccountRole.WRITABLE],
      [address(token.topTickArray), AccountRole.WRITABLE],
    ]);
  });

  test("refused with InvalidActivationAccess at its first instruction, and nothing else", () => {
    const ok = (err: unknown) =>
      failedNames(outsideRefusalChecks({ err, logs: [] })).length === 0;
    expect(ok({ InstructionError: [0, { Custom: 6040 }] })).toBe(true);
    expect(ok({ InstructionError: [0n, { Custom: 6040n }] })).toBe(true);
    expect(ok({ InstructionError: [0, { Custom: 6020 }] })).toBe(false);
    expect(ok({ InstructionError: [1, { Custom: 6040 }] })).toBe(false);
    expect(ok({ InstructionError: [0, "InvalidAccountData"] })).toBe(false);
    expect(ok("AccountNotFound")).toBe(false);
    expect(ok(null)).toBe(false);
    expect(customErrorAt({ InstructionError: [0, { Custom: 3012 }] }, 0)).toBe(
      3012
    );
  });
});
