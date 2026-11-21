/**
 * The read-backs of scripts/pull-devnet.ts for a Bench token on Meteora
 * DLMM Pro (docs/dlmm-pro.md, section 2, items 3 to 6): what the owner's
 * page shows of the token, the pull, the owner's claim, Bench's collection,
 * and a stranger's position that DLMM Pro must refuse in a pool closed to
 * everyone but the token state. Every check is a pure function of what the
 * script read before and after, and of the event the instruction wrote as
 * the program's call to itself (dlmm-devnet.ts: dlmmRunsOf).
 *
 * What a pull is held to (docs/dlmm-pro.md, section 2, items 4 and 8):
 * - the pool pays out exactly what "trusted with" said before it (what the
 *   owner's page showed: app/lib/dlmm/numbers.ts, pullLamports), besides
 *   the position's fees it claims;
 * - the owner receives exactly what the page showed: "trusted with", their
 *   half of the fees and what waited, less the fee and the tip they paid;
 * - where it took the position out and sold into its own order, the price
 *   ends exactly on the floor, on the floor's own tick, and the vault's
 *   tokens are back in the position; where "trusted with" was 0 (on the
 *   floor, or dust), it only claims and pays, and the pool is as it was;
 * - Bench's payer ends with what it had, or higher by exactly what others
 *   had sent to the addresses whose rent it lends: the wrapped-SOL
 *   account's gift up to that account's rent, plus the temporary order's
 *   three accounts' whole where the pull made an order.
 *
 * Pure: no chain access beyond address math, no server-only code, no
 * Meteora SDK (the stranger's position is built from DLMM Pro's interface
 * file, anchor/idls/dlmm_pro.json, as tests/dlmm-e2e builds the one
 * instruction of DLMM Pro's that the app never builds).
 */
import {
  AccountRole,
  getI32Encoder,
  getU32Encoder,
  type AccountMeta,
  type AccountSignerMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import type {
  DlmmPool as DlmmPoolRecord,
  FeesClaimedEvent,
  FeesCollectedEvent,
  PulledEvent,
} from "../../app/generated/bench";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmTickArray,
  type DlmmPool,
} from "../../app/lib/dlmm/accounts";
import {
  findDlmmNftAccountAddress,
  findDlmmPositionAddress,
} from "../../app/lib/dlmm/addresses";
import { pullLamports } from "../../app/lib/dlmm/numbers";
import {
  benchPoolOf,
  dlmmPoolOpened,
  dlmmPoolPaused,
  slotLiquidity,
} from "../../app/lib/dlmm/pool";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_INVALID_ACTIVATION_ACCESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../../app/lib/dlmm/program";
import { sqrtPriceAtTick, tickArrayIndexOf } from "../../app/lib/dlmm/ticks";
import { TOKEN_2022_PROGRAM_ADDRESS } from "../../app/lib/launch-addresses";
import { check, formatSol, type Check } from "./dlmm-devnet";
import type { AccountData } from "./dlmm-devnet-launch";

// ---------------------------------------------------------------- the token as its owner's page reads it

/** What the market reads of a DLMM Pro token: its record's pool, the two tick arrays of its range, the position, and Bench's vault. */
export type DlmmMarketInput = {
  mint: Address;
  record: Pick<
    DlmmPoolRecord,
    | "pool"
    | "floorSqrtPrice"
    | "floorTick"
    | "tickSpacing"
    | "orderLamports"
    | "orderSaleTokens"
  >;
  pool: AccountData | null;
  floorTickArray: AccountData | null;
  topTickArray: AccountData | null;
  position: AccountData | null;
  /** The unsold tokens in Bench's vault, `["token_vault", mint]`. */
  vaultTokens: bigint;
};

/** A DLMM Pro token as the scripts show and check it. */
export type DlmmMarket = {
  /** The pool's header, decoded whatever it holds; null if it isn't DLMM Pro's pool of the token against wrapped SOL. */
  header: DlmmPool | null;
  /** DLMM Pro opened the pool (a swap reached the target): pulls have ended, and a claim pays only what waits. */
  opened: boolean;
  /** Meteora's operators switched something off in the pool: no pull then. */
  paused: boolean;
  sqrtPrice: bigint;
  tickCurrent: number;
  /** The range's liquidity, from the floor tick: the program's position, 0 once a pull left nothing in it. */
  rangeLiquidity: bigint;
  /** All liquidity in the program's position. */
  positionLiquidity: bigint;
  /**
   * "Trusted with": what the owner's pull would pay them now, apart from the
   * fees, as the market's snapshot works it out (app/lib/server/
   * market-chain.ts, dlmmMarketOf): pullLamports on a pool that reads as
   * Bench's on the record's floor; 0 for a pool DLMM Pro opened, one
   * Meteora paused, and one that doesn't read as Bench's.
   */
  trustedWith: bigint;
};

function decoded<T>(
  account: AccountData | null,
  decode: (data: Uint8Array) => T
): T | null {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  try {
    return decode(account.data);
  } catch {
    return null;
  }
}

/** A DLMM Pro token as its owner's page reads it (see `DlmmMarket`). */
export function dlmmMarketOf(input: DlmmMarketInput): DlmmMarket {
  const { record } = input;
  const header = decoded(input.pool, decodeDlmmPool);
  const own = header && header.tokenXMint === input.mint ? header : null;
  const floorArray = decoded(input.floorTickArray, decodeDlmmTickArray);
  const floorTick =
    floorArray &&
    floorArray.pool === record.pool &&
    floorArray.tickIndex ===
      tickArrayIndexOf(record.floorTick, record.tickSpacing)
      ? floorArray.ticks.find((tick) => tick.tickId === record.floorTick)
      : undefined;
  const position = decoded(input.position, decodeDlmmPositionArray);
  const bench = benchPoolOf({
    address: record.pool,
    mint: input.mint,
    pool: input.pool,
    floorTickArray: input.floorTickArray,
    topTickArray: input.topTickArray,
  });
  const trustedWith =
    own && bench && bench.floor.sqrtPrice === record.floorSqrtPrice
      ? dlmmPoolPaused(own)
        ? 0n
        : pullLamports(bench, {
            vaultTokens: input.vaultTokens,
            orderLamports: record.orderLamports,
            orderSaleTokens: record.orderSaleTokens,
          })
      : 0n;
  return {
    header: own,
    opened: own !== null && dlmmPoolOpened(own),
    paused: own !== null && dlmmPoolPaused(own),
    sqrtPrice: own?.sqrtPrice ?? 0n,
    tickCurrent: own?.tickCurrentId ?? 0,
    rangeLiquidity: floorTick?.liquidityGross ?? 0n,
    positionLiquidity:
      position && position.pool === record.pool
        ? position.slots.reduce((sum, slot) => sum + slotLiquidity(slot), 0n)
        : 0n,
    trustedWith,
  };
}

/** Where the price stands against the floor, for the output. */
export function dlmmPriceLine(
  market: Pick<DlmmMarket, "sqrtPrice" | "tickCurrent">,
  record: Pick<DlmmPoolRecord, "floorSqrtPrice" | "floorTick">
): string {
  if (market.sqrtPrice === record.floorSqrtPrice)
    return market.tickCurrent === record.floorTick
      ? "on the floor"
      : "on the floor, its tick crossed";
  if (market.sqrtPrice < record.floorSqrtPrice) return "BELOW the floor";
  const ratio =
    (market.sqrtPrice * market.sqrtPrice * 1_000_000n) /
    (record.floorSqrtPrice * record.floorSqrtPrice);
  return `${Number(ratio) / 1_000_000} times the floor's price`;
}

/**
 * The liquidity `tokens` base units make from the floor to the top, tokens
 * only: what the program puts back after a pull (math.rs:
 * token_only_liquidity), rounded down. 0 for fewer tokens than one unit of
 * liquidity holds at the floor (about 14.5 base units at Bench's floor).
 */
export function tokenOnlyLiquidity(
  tokens: bigint,
  floorSqrtPrice: bigint,
  topSqrtPrice: bigint
): bigint {
  return (
    ((tokens * floorSqrtPrice * topSqrtPrice) /
      (topSqrtPrice - floorSqrtPrice)) >>
    64n
  );
}

// ---------------------------------------------------------------- Bench's payer around a pull

/**
 * What Bench's payer must end with after a pull, against what it had: what
 * others had sent to the addresses whose rent it lends (docs/dlmm-pro.md,
 * section 2, item 8; app/lib/server/pull-relay.ts: payerMovement). The
 * wrapped-SOL account is created from what lies there and the payer's
 * lamports, and its whole rent goes back to the payer: the gift up to that
 * rent is the payer's gain (above it, the owner's). The temporary order's
 * three accounts give the payer everything that lay there, where the pull
 * made an order; without one they are left as they were.
 */
export function payerGainOfPull(input: {
  wsolLying: bigint;
  tokenAccountRent: bigint;
  orderLying: readonly bigint[];
  orderMade: boolean;
}): bigint {
  const wsol =
    input.wsolLying < input.tokenAccountRent
      ? input.wsolLying
      : input.tokenAccountRent;
  const order = input.orderMade
    ? input.orderLying.reduce((sum, lamports) => sum + lamports, 0n)
    : 0n;
  return wsol + order;
}

// ---------------------------------------------------------------- the pull

/** What a pull can change, read once before it and once after. */
export type PullSnapshot = {
  /** Where the pool's price stands, and what its range and the program's position hold (`dlmmMarketOf`). */
  sqrtPrice: bigint;
  tickCurrent: number;
  rangeLiquidity: bigint;
  positionLiquidity: bigint;
  /** Base units: Bench's token vault and the pool's reserve of the token. */
  vaultTokens: bigint;
  reserveXTokens: bigint;
  /** The pool's wrapped SOL: its reserve of SOL, as a token amount. */
  reserveYLamports: bigint;
  /** Lamports: the owner's wallet, Bench's payer, Bench's fee account, the token's SOL vault. */
  owner: bigint;
  payer: bigint;
  benchFees: bigint;
  saleVault: bigint;
  /** Lamports at the pull's wrapped-SOL address and at the temporary order's three addresses (0 unless someone sent some). */
  wsolLying: bigint;
  orderLying: readonly [bigint, bigint, bigint];
  /** The launch record's pulls, and the owner's pull keys' counter. */
  pulls: number;
  counter: bigint;
};

export type DlmmPullInput = {
  mint: Address;
  owner: Address;
  record: Pick<
    DlmmPoolRecord,
    "floorSqrtPrice" | "floorTick" | "topTick" | "orderSaleTokens"
  >;
  /**
   * What the owner's page showed before the pull: "trusted with", and the
   * claim box (app/lib/claim-fees/preview.ts): the position's fees, Bench's
   * half, and what a claim would pay the owner (their half and what waited).
   */
  shown: { trustedWith: bigint; fees: bigint; bench: bigint; owner: bigint };
  before: PullSnapshot;
  after: PullSnapshot & { wsolExists: boolean };
  /** The `Pulled` event, from the program's call to itself; null where it couldn't be read. */
  event: PulledEvent | null;
  /** What the owner paid to send it: the network fee and the tip. */
  fee: bigint;
  tip: bigint;
  /** The rent minimum of a wallet (an account without data) and of a token account. */
  rents: { wallet: bigint; tokenAccount: bigint };
};

/**
 * The pull's read-back (see the top of this file), check by check. Which
 * way the pull had to go is read from what the page showed before it:
 * "trusted with" 0 means it only claims and pays; more than 0, it takes the
 * position out and, with a token to sell, sells into its own order.
 */
export function dlmmPullChecks(input: DlmmPullInput): Check[] {
  const { before, after, event, shown, record } = input;
  const checks: Check[] = [];
  const sold = event?.tokensSold ?? 0n;
  const orderMade = sold > 0n;

  checks.push(
    check(
      "the pull's event, from the program's call to itself, names this token, its owner and the next pull number, no restart owed",
      event !== null &&
        event.mint === input.mint &&
        event.owner === input.owner &&
        event.pulls === before.pulls + 1 &&
        !event.restartPending,
      event ? `pull number ${event.pulls}` : "no event"
    )
  );
  const feesClaimed = event?.feesClaimed ?? 0n;
  const paidOut = before.reserveYLamports - after.reserveYLamports;
  checks.push(
    check(
      "the pool paid out exactly what 'trusted with' said before the pull, besides the fees the pull claimed",
      event !== null && paidOut - feesClaimed === shown.trustedWith,
      `${paidOut - feesClaimed} lamports against ${shown.trustedWith}`
    )
  );
  checks.push(
    check(
      "the fees the pull claimed are the ones the owner's page read",
      event !== null && feesClaimed === shown.fees,
      `${feesClaimed} lamports, ${shown.fees} read`
    )
  );
  // What lay at the wrapped-SOL address beyond its rent is the owner's.
  const giftToOwner =
    before.wsolLying > input.rents.tokenAccount
      ? before.wsolLying - input.rents.tokenAccount
      : 0n;
  const payout = shown.trustedWith + shown.owner + giftToOwner;
  const ownerGained = after.owner - before.owner;
  checks.push(
    check(
      "the owner received exactly what the page showed: 'trusted with', their half of the fees and what waited, less the fee and the tip they paid",
      event !== null &&
        event.paid === payout &&
        event.kept === 0n &&
        ownerGained === payout - input.fee - input.tip,
      `${formatSol(ownerGained)} SOL gained; paid ${event?.paid ?? "?"} lamports, ${payout} shown${giftToOwner > 0n ? ` (${giftToOwner} of them sent ahead to the wrapped-SOL address)` : ""}`
    )
  );
  checks.push(
    check(
      "Bench's fee account gained Bench's half of the claimed fees, rounded down",
      event !== null &&
        event.benchFees === shown.bench &&
        after.benchFees - before.benchFees === event.benchFees &&
        (event.benchFees === feesClaimed / 2n || event.benchFees === 0n),
      `${event?.benchFees ?? "?"} of ${feesClaimed} lamports`
    )
  );
  const gain = payerGainOfPull({
    wsolLying: before.wsolLying,
    tokenAccountRent: input.rents.tokenAccount,
    orderLying: before.orderLying,
    orderMade,
  });
  checks.push(
    check(
      "Bench's payer ends with what it had, or higher by exactly what others had sent to the addresses whose rent it lends",
      after.payer - before.payer === gain,
      `${after.payer - before.payer} lamports, ${gain} sent ahead`
    )
  );
  checks.push(
    check(
      orderMade
        ? "the temporary order's three accounts are closed again"
        : "no order was made: the order's three addresses are as they were",
      after.orderLying.every((lamports, at) =>
        orderMade ? lamports === 0n : lamports === before.orderLying[at]
      )
    )
  );
  checks.push(
    check(
      "the wrapped-SOL account of the pull is gone again",
      !after.wsolExists
    )
  );
  checks.push(
    check(
      "the token's SOL vault holds its rent and what was kept, nothing more",
      after.saleVault === input.rents.wallet + (event?.kept ?? 0n),
      `${after.saleVault} lamports`
    )
  );
  checks.push(
    check(
      "no token left Bench's vault and the pool together",
      before.vaultTokens + before.reserveXTokens ===
        after.vaultTokens + after.reserveXTokens,
      `${after.vaultTokens} base units in the vault`
    )
  );

  if (shown.trustedWith === 0n)
    checks.push(
      check(
        "on the floor already, or dust: the pull only claimed and paid, and the pool is as it was",
        event !== null &&
          sold === 0n &&
          event.restartLiquidity === 0n &&
          after.sqrtPrice === before.sqrtPrice &&
          after.tickCurrent === before.tickCurrent &&
          after.rangeLiquidity === before.rangeLiquidity &&
          after.positionLiquidity === before.positionLiquidity
      )
    );
  else if (orderMade || event === null) {
    checks.push(
      check(
        "the price ends exactly on the floor, on the floor's own tick",
        after.sqrtPrice === record.floorSqrtPrice &&
          after.tickCurrent === record.floorTick,
        `tick ${after.tickCurrent}`
      )
    );
    checks.push(
      check(
        "the pull's own sale sold at most the template's sale",
        orderMade && sold <= record.orderSaleTokens,
        `${sold} base units`
      )
    );
    const restart = event?.restartLiquidity ?? -1n;
    checks.push(
      check(
        "the vault's tokens are back in the position: the range and the position hold the restart's liquidity, what stays in the vault makes none",
        after.rangeLiquidity === restart &&
          after.positionLiquidity === restart &&
          tokenOnlyLiquidity(
            after.vaultTokens,
            record.floorSqrtPrice,
            sqrtPriceAtTick(record.topTick)
          ) === 0n,
        `liquidity ${restart}, ${after.vaultTokens} base units left in the vault`
      )
    );
  } else
    checks.push(
      check(
        "nothing left to sell: everything out, no sale, the position empty",
        event.restartLiquidity === 0n &&
          after.positionLiquidity === 0n &&
          after.rangeLiquidity === 0n
      )
    );

  checks.push(
    check(
      "the record counts the pull, and the pull keys' counter moved by one",
      after.pulls === before.pulls + 1 && after.counter === before.counter + 1n
    )
  );
  return checks;
}

// ---------------------------------------------------------------- the claim and the collection

/** What a claim or a collection can change, read before and after. */
export type FeeSnapshot = {
  /** The claim box's numbers (app/lib/claim-fees/preview.ts). */
  fees: { fees: bigint; bench: bigint; waiting: bigint; owner: bigint };
  sqrtPrice: bigint;
  rangeLiquidity: bigint;
  positionLiquidity: bigint;
  vaultTokens: bigint;
  reserveYLamports: bigint;
  owner: bigint;
  payer: bigint;
  benchFees: bigint;
};

/** Where lamports sent to the wrapped-SOL address beforehand went: up to its rent to the fee payer, the rest to the owner (fees.rs). */
export type SentAhead = { toPayer: bigint; toOwner: bigint };

/** Neither a claim nor a collection may move the price, the liquidity or a token, and either takes the position's fees whole. */
function untouchedChecks(before: FeeSnapshot, after: FeeSnapshot): Check[] {
  const paidOut = before.reserveYLamports - after.reserveYLamports;
  return [
    check(
      "the price, the range's liquidity and the position's didn't move",
      after.sqrtPrice === before.sqrtPrice &&
        after.rangeLiquidity === before.rangeLiquidity &&
        after.positionLiquidity === before.positionLiquidity
    ),
    check(
      "no token moved in or out of the program's vault",
      after.vaultTokens === before.vaultTokens
    ),
    check(
      "the pool paid out exactly the position's fees",
      paidOut === before.fees.fees,
      `${paidOut} lamports`
    ),
    check(
      "nothing is left unclaimed in the position",
      after.fees.fees === 0n,
      `${after.fees.fees} lamports`
    ),
  ];
}

/**
 * The owner's claim, read back: what Bench told them, the program's event
 * (from its call to itself), what reached their wallet, Bench's half, the
 * pool untouched but for its fees, and Bench's payer, which pays the
 * claim's two signatures and lends the wrapped-SOL account's rent.
 */
export function dlmmClaimChecks(input: {
  mint: Address;
  owner: Address;
  before: FeeSnapshot;
  after: FeeSnapshot;
  /** What Bench's prepare answered the owner's browser. */
  told: { owner: bigint; bench: bigint };
  event: FeesClaimedEvent | null;
  ahead: SentAhead;
  /** The claim's network fee, which Bench's payer pays. */
  fee: bigint;
}): Check[] {
  const { before, after, event, ahead } = input;
  return [
    check(
      "Bench told the owner what the claim would pay",
      input.told.owner === before.fees.owner &&
        input.told.bench === before.fees.bench,
      `${input.told.owner} lamports to the owner, ${input.told.bench} to Bench`
    ),
    check(
      "the program's event, from its call to itself, says the same",
      event !== null &&
        event.mint === input.mint &&
        event.owner === input.owner &&
        event.feesClaimed === before.fees.fees &&
        event.benchFees === before.fees.bench &&
        // What was sent ahead isn't fees, but the owner is paid its rest.
        event.paid === before.fees.owner + ahead.toOwner,
      event
        ? `fees ${event.feesClaimed}, Bench ${event.benchFees}, paid ${event.paid}`
        : "no event"
    ),
    check(
      ahead.toOwner > 0n
        ? "the owner's wallet gained what their page showed, and what was sent ahead beyond the rent"
        : "the owner's wallet gained exactly what their page showed",
      after.owner - before.owner === before.fees.owner + ahead.toOwner,
      `${after.owner - before.owner} lamports`
    ),
    check(
      "Bench's fee account gained Bench's half of the position's fees",
      after.benchFees - before.benchFees === before.fees.bench,
      `${after.benchFees - before.benchFees} lamports`
    ),
    check(
      "nothing waits in the token's SOL vault any more",
      after.fees.waiting === 0n,
      `${after.fees.waiting} lamports`
    ),
    ...untouchedChecks(before, after),
    check(
      "Bench's payer paid the fee for two signatures, nothing else",
      before.payer - after.payer + ahead.toPayer === input.fee &&
        input.fee === 10_000n,
      `${before.payer - after.payer + ahead.toPayer} lamports`
    ),
  ];
}

/**
 * Bench's collection, read back: the program's event (from its call to
 * itself), Bench's half in its fee account, the owner's half waiting in the
 * token's SOL vault, the owner's wallet and the pool untouched but for the
 * fees, and Bench's payer, which pays the fee and lends the wrapped-SOL
 * account's rent.
 */
export function dlmmCollectChecks(input: {
  mint: Address;
  before: FeeSnapshot;
  after: FeeSnapshot;
  event: FeesCollectedEvent | null;
  ahead: SentAhead;
  /** The collection's network fee, priority fee included, which Bench's payer pays. */
  fee: bigint;
}): Check[] {
  const { before, after, event, ahead } = input;
  return [
    check(
      "the program's event, from its call to itself, says what was collected",
      event !== null &&
        event.mint === input.mint &&
        event.feesClaimed === before.fees.fees &&
        event.benchFees === before.fees.bench &&
        event.kept === before.fees.fees - before.fees.bench,
      event
        ? `fees ${event.feesClaimed}, Bench ${event.benchFees}, kept ${event.kept}`
        : "no event"
    ),
    check(
      "Bench's fee account gained Bench's half of the position's fees",
      after.benchFees - before.benchFees === before.fees.bench &&
        before.fees.bench === before.fees.fees / 2n,
      `${after.benchFees - before.benchFees} lamports`
    ),
    check(
      "the owner's half waits in the token's SOL vault",
      after.fees.waiting - before.fees.waiting ===
        before.fees.fees - before.fees.bench + ahead.toOwner,
      `${after.fees.waiting - before.fees.waiting} lamports more`
    ),
    check("the owner's wallet didn't move", after.owner === before.owner),
    ...untouchedChecks(before, after),
    check(
      "a claim would now pay the owner what waits",
      after.fees.owner === after.fees.waiting,
      `${after.fees.owner} lamports`
    ),
    check(
      "Bench's payer paid the collection's fee, nothing else",
      before.payer - after.payer + ahead.toPayer === input.fee,
      `${before.payer - after.payer + ahead.toPayer} lamports, fee ${input.fee}`
    ),
  ];
}

// ---------------------------------------------------------------- a stranger's position

/**
 * DLMM Pro's `open_position` as its interface file has it
 * (anchor/idls/dlmm_pro.json), written out by hand as scripts/lib/
 * damm-trades.ts writes DAMM v2's: the scripts run under Node, which loads
 * no JSON without an import attribute. dlmm-devnet-pull.test.ts holds both
 * to the interface file.
 */
export const OPEN_POSITION_DISCRIMINATOR = Uint8Array.from([
  135, 128, 47, 77, 15, 152, 240, 49,
]);
/** Its accounts in order, each with whether it is written and whether it signs. */
export const OPEN_POSITION_ACCOUNTS: readonly {
  name: string;
  writable: boolean;
  signer: boolean;
}[] = [
  { name: "pool", writable: false, signer: false },
  { name: "pool_authority", writable: false, signer: false },
  { name: "nft_mint", writable: true, signer: true },
  { name: "nft_account", writable: true, signer: false },
  { name: "position", writable: true, signer: false },
  { name: "owner", writable: false, signer: false },
  { name: "payer", writable: true, signer: true },
  { name: "token_program", writable: false, signer: false },
  { name: "system_program", writable: false, signer: false },
  { name: "associated_token_program", writable: false, signer: false },
  { name: "event_authority", writable: false, signer: false },
  { name: "program", writable: false, signer: false },
];

/**
 * DLMM Pro's `open_position` for `owner`, over the program's own range,
 * paid by `owner`: a position of a stranger's own in the token's pool,
 * which DLMM Pro refuses in a pool closed to everyone but the token state
 * (`InvalidActivationAccess`; tests/dlmm_outsiders.rs builds the same). Its
 * accounts and their roles are the interface file's, by name, followed by
 * the tick arrays of the range's two ends. Nothing is sent: the script
 * only simulates it.
 */
export async function getOutsidePositionInstruction(input: {
  pool: Address;
  owner: TransactionSigner;
  nftMint: TransactionSigner;
  floorTick: number;
  topTick: number;
  tickArrayLower: Address;
  tickArrayUpper: Address;
}): Promise<Instruction> {
  const [nftAccount, position] = await Promise.all([
    findDlmmNftAccountAddress({
      nftMint: input.nftMint.address,
      owner: input.owner.address,
    }),
    findDlmmPositionAddress(input.nftMint.address),
  ]);
  const named: Record<string, Address | TransactionSigner> = {
    pool: input.pool,
    pool_authority: DLMM_POOL_AUTHORITY_ADDRESS,
    nft_mint: input.nftMint,
    nft_account: nftAccount,
    position,
    owner: input.owner.address,
    payer: input.owner,
    token_program: TOKEN_2022_PROGRAM_ADDRESS,
    system_program: "11111111111111111111111111111111" as Address,
    associated_token_program:
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" as Address,
    event_authority: DLMM_EVENT_AUTHORITY_ADDRESS,
    program: DLMM_PRO_PROGRAM_ADDRESS,
  };
  const accounts: (AccountMeta | AccountSignerMeta)[] =
    OPEN_POSITION_ACCOUNTS.map((meta) => {
      const value = named[meta.name];
      const address = typeof value === "string" ? value : value.address;
      if (meta.signer && typeof value !== "string")
        return {
          address,
          role: meta.writable
            ? AccountRole.WRITABLE_SIGNER
            : AccountRole.READONLY_SIGNER,
          signer: value,
        };
      return {
        address,
        role: meta.writable ? AccountRole.WRITABLE : AccountRole.READONLY,
      };
    });
  accounts.push(
    { address: input.tickArrayLower, role: AccountRole.WRITABLE },
    { address: input.tickArrayUpper, role: AccountRole.WRITABLE }
  );
  // OpenPositionParameters: one TickRange (i32, i32) in a Borsh vector.
  return {
    programAddress: DLMM_PRO_PROGRAM_ADDRESS,
    accounts,
    data: Uint8Array.from([
      ...OPEN_POSITION_DISCRIMINATOR,
      ...getU32Encoder().encode(1),
      ...getI32Encoder().encode(input.floorTick),
      ...getI32Encoder().encode(input.topTick),
    ]),
  };
}

/** The program error a node's error names at instruction `index`: `{ InstructionError: [index, { Custom: code }] }`; null for anything else. */
export function customErrorAt(err: unknown, index: number): number | null {
  if (typeof err !== "object" || err === null || !("InstructionError" in err))
    return null;
  const failure = (err as { InstructionError: unknown }).InstructionError;
  if (
    !Array.isArray(failure) ||
    failure.length !== 2 ||
    Number(failure[0]) !== index
  )
    return null;
  const custom = (failure[1] as { Custom?: unknown } | null)?.Custom;
  return typeof custom === "number" || typeof custom === "bigint"
    ? Number(custom)
    : null;
}

/** The check of a stranger's position, simulated: DLMM Pro refuses it at its first instruction with `InvalidActivationAccess`. */
export function outsideRefusalChecks(simulation: {
  err: unknown;
  logs: readonly string[] | null;
}): Check[] {
  const code = customErrorAt(simulation.err, 0);
  return [
    check(
      "DLMM Pro refuses a stranger's position in the pool (InvalidActivationAccess, 6040), in simulation",
      code === DLMM_INVALID_ACTIVATION_ACCESS,
      code !== null
        ? `error ${code}`
        : simulation.err
          ? // The node's own structured error (an unfunded wallet, say): no text of it.
            `another error: ${JSON.stringify(simulation.err, (_, value) =>
              typeof value === "bigint" ? Number(value) : value
            )}`
          : "it would have landed"
    ),
  ];
}
