/**
 * A member's positions and what they are worth: pure, from what their own
 * browser read of their wallet (holdings.ts) and the market's list of live
 * tokens, which is the same for everyone (docs/docs-index.md, step 9). The
 * header's portfolio, "You hold" and My Portfolio are this.
 *
 * - **A token position** is a live Bench token the wallet holds: a mint in
 *   the market's list, over all the wallet's accounts of it. Other mints in
 *   the wallet aren't Bench's and aren't positions. A token that launched
 *   in the last minute shows once the list has it.
 * - **It is worth** its tokens at the market's price, in lamports, rounded
 *   down (`valueOf`): the price everyone sees, not what a sale of all of it
 *   would bring, as the leaderboard counts it (part 9).
 * - **A deposit** in a trusted sale is worth what was deposited and not
 *   taken back, and cost the same, until the launch pays it out in tokens.
 * - **Tokens that wait** for the wallet after a sale's payout (holdings.ts:
 *   the second review's H-04) go with the token's position, which is there
 *   for them even where the wallet holds none of the token yet. They count
 *   once they are in the wallet: until then they are said in words, and
 *   neither its worth nor its cost counts them.
 * - **What a token position cost** is the average cost of the tokens held
 *   now, worked out from the history of its accounts (load-costs.ts). Until
 *   every one is known, the total isn't: it is never guessed.
 */
import type { Address } from "@solana/kit";
import type { MarketToken } from "../market/types";
import type { HeldWaiting, Holdings } from "./holdings";

export type TokenPosition = {
  kind: "token";
  /** The live token, as the market's list has it. */
  token: MarketToken;
  /** What the wallet holds, in base units, over all its accounts of the mint. */
  amount: bigint;
  /** The wallet's token accounts of the mint. */
  accounts: readonly Address[];
  /** At the market's price, in lamports, rounded down. */
  value: bigint;
  /** A trusted sale's tokens that wait for the wallet, where some do (holdings.ts). */
  waiting?: HeldWaiting;
};

export type DepositPosition = {
  kind: "deposit";
  mint: Address;
  /** The sale's token number; null where it couldn't be found. */
  number: number | null;
  /** Deposited and not taken back, in lamports: what it is worth and cost. */
  lamports: bigint;
};

export type Position = TokenPosition | DepositPosition;

/** What a token position cost, as load-costs.ts works it out. */
export type PositionCost = {
  /** In lamports, fees included; null where it can't be told. */
  invested: bigint | null;
  /** Some of the tokens came in from elsewhere and count as costing nothing. */
  received: boolean;
};

/** The decimals of a market price in SOL (MarketPrice.sol: rounded down to 15). */
const PRICE_DECIMALS = 15;
/** 10^(PRICE_DECIMALS + token decimals − SOL decimals) = 10^(15 + 6 − 9). */
const PRICE_TO_LAMPORTS = 10n ** 12n;

/**
 * `amount` base units (6 decimals) at `priceSol` SOL a token, in lamports,
 * rounded down; null if `priceSol` isn't a decimal number of at most 15
 * decimals, as the market writes its prices.
 */
export function valueOf(amount: bigint, priceSol: string): bigint | null {
  const match = /^(\d+)(?:\.(\d{1,15}))?$/.exec(priceSol);
  if (!match) return null;
  const [, whole, fraction = ""] = match;
  const scaled =
    BigInt(whole) * 10n ** BigInt(PRICE_DECIMALS) +
    BigInt(fraction.padEnd(PRICE_DECIMALS, "0"));
  return (amount * scaled) / PRICE_TO_LAMPORTS;
}

/** What a position is worth now, in lamports. */
export function worthOf(position: Position): bigint {
  return position.kind === "token" ? position.value : position.lamports;
}

/**
 * What a position cost: a deposit what was deposited; a token what
 * `costs` says, undefined while it hasn't said yet.
 */
export function costOf(
  position: Position,
  costs: ReadonlyMap<Address, PositionCost> | null
): PositionCost | undefined {
  if (position.kind === "deposit")
    return { invested: position.lamports, received: false };
  return costs?.get(position.token.mint as Address);
}

/** The largest first; the lower token number first where two are worth the same. */
function byWorth(a: Position, b: Position): number {
  const [worthA, worthB] = [worthOf(a), worthOf(b)];
  if (worthA !== worthB) return worthA > worthB ? -1 : 1;
  return numberOf(a) - numberOf(b);
}

/** A position's token number, for ordering: one without a number last. */
function numberOf(position: Position): number {
  if (position.kind === "token") return position.token.number;
  return position.number ?? Number.MAX_SAFE_INTEGER;
}

/**
 * The member's positions (see above), the largest first: every live token
 * of the list the wallet holds some of, or whose sale's tokens wait for it,
 * and every deposit.
 */
export function positionsOf(
  holdings: Holdings,
  tokens: readonly MarketToken[]
): Position[] {
  const listed = new Map(tokens.map((token) => [token.mint, token]));
  const positions: Position[] = [];
  const mints = new Set([
    ...holdings.tokens.keys(),
    ...holdings.waiting.keys(),
  ]);
  for (const mint of mints) {
    const held = holdings.tokens.get(mint) ?? { accounts: [], amount: 0n };
    const waits = holdings.waiting.get(mint);
    if (held.amount === 0n && !waits) continue;
    const token = listed.get(mint);
    if (!token) continue;
    const value = valueOf(held.amount, token.price.sol);
    // A price that can't be read values nothing: no figure is made up.
    if (value === null) continue;
    positions.push({
      kind: "token",
      token,
      amount: held.amount,
      accounts: held.accounts,
      value,
      ...(waits ? { waiting: waits } : {}),
    });
  }
  for (const [mint, deposit] of holdings.deposits)
    positions.push({
      kind: "deposit",
      mint,
      number: deposit.number,
      lamports: deposit.lamports,
    });
  return positions.sort(byWorth);
}

/** The portfolio's figures, over all its positions. */
export type PortfolioTotals = {
  /** How many positions there are. */
  count: number;
  /** What they are worth together, in lamports. */
  value: bigint;
  /** What they cost together; null while any token position's cost isn't known. */
  invested: bigint | null;
  /** `value` − `invested`; null with it. */
  pnl: bigint | null;
  /** Some tokens held came in from elsewhere and count as costing nothing. */
  received: boolean;
};

/** The figures of `positions`, with what each token position cost by `costs`. */
export function totalsOf(
  positions: readonly Position[],
  costs: ReadonlyMap<Address, PositionCost> | null
): PortfolioTotals {
  let value = 0n;
  let invested: bigint | null = 0n;
  let received = false;
  for (const position of positions) {
    value += worthOf(position);
    const cost = costOf(position, costs);
    if (cost?.received) received = true;
    invested =
      invested === null || cost === undefined || cost.invested === null
        ? null
        : invested + cost.invested;
  }
  return {
    count: positions.length,
    value,
    invested,
    pnl: invested === null ? null : value - invested,
    received,
  };
}

/** Whether the wallet holds any of `mint`: the Trade page's "You hold". */
export function holdsToken(holdings: Holdings, mint: string): boolean {
  return (holdings.tokens.get(mint as Address)?.amount ?? 0n) > 0n;
}
