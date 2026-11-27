import type { Address } from "@solana/kit";
import { payoutEventsOf, tokenTransferOf } from "../chain/payouts";
import { placedTradesOf } from "../chain/pool-swaps";
import type {
  ChainTokenBalance,
  ChainTransaction,
} from "../chain/transactions";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
} from "../launch-addresses";

/**
 * What the tokens a member holds now cost them: "invested" on My Portfolio
 * (docs/docs-index.md, step 9, part 8), worked out in the member's own
 * browser from their wallet's own history of each token (the second rule
 * for every page: a member's own figures are read by their own browser;
 * Bench's server works nothing out from a member's wallet). Pure:
 * history.ts reads the transactions, load-costs.ts puts the two together
 * and keeps what can't change any more.
 *
 * **"Invested" is the average cost of the tokens held now:** what was paid
 * for them, the trading fee included, without network fees and account
 * rent. Tokens from a trusted sale cost what of the deposit bought them:
 * since step 15 the part the fill took, not what came back. Tokens
 * sent in from elsewhere cost nothing, and the position is marked
 * (`received`). Where the history doesn't add up to what is held now,
 * "invested" stays empty (null) and isn't guessed.
 *
 * **The replay.** Per wallet and token, over all of the wallet's token
 * accounts of the mint together, every landed transaction that touched any
 * of them, the oldest first. A transaction that failed changes nothing.
 * - **What a transaction changed** comes from its token balances, before and
 *   after, by account. An account counts as the wallet's on one side where
 *   the node recorded it there as a token account of the mint owned by the
 *   wallet (or, where the node recorded no owner, if it is one of the
 *   accounts the page read now); an account without such an entry holds
 *   none of the wallet's tokens there (it was created or closed in the
 *   transaction, or was someone else's). So tokens that move between the
 *   wallet's own accounts change nothing, a token account handed to the
 *   wallet brings its tokens in, and one handed away takes them out.
 * - **A buy by the wallet:** a swap event of the token's own pool whose payer
 *   is the wallet, read as the server reads a trade
 *   (app/lib/chain/pool-swaps.ts: from the call DLMM Pro makes to itself, its
 *   `EvtSwap`, never from the logs; Bench's own swaps are none). The tokens
 *   cost what the wallet paid, the fee included.
 * - **A sale by the wallet,** the same swap the other way: the tokens leave
 *   at the average cost. What the sale brought doesn't count: "invested" is
 *   what the tokens still held cost.
 * - **A trusted sale's payout to the wallet:** a Token-program transfer out
 *   of the mint's payout vault (`["payout_vault", mint]` of Bench's
 *   program, which only the program can move tokens out of) into one of
 *   the wallet's accounts, with Bench's `PaidOut` event for the wallet in
 *   the same transaction, read from Bench's own frame in the logs
 *   (app/lib/chain/payouts.ts). The tokens cost what the fill took of the
 *   deposit (the event's `filled`; the SOL refunded beside them is no
 *   cost), and in an event from before the fill (devnet's older ones) the
 *   whole deposit. The k-th such transfer goes with the k-th event for the
 *   wallet that paid tokens (the program pays its tickets in one order:
 *   their events, and their transfers), and the two must name the same
 *   amount. An event that can't be read (Solana keeps 10,000
 *   bytes of logs), a transfer without its event or an event without its
 *   transfer: the history can't be told. An event that paid 0 tokens moved
 *   nothing, and nothing held cost anything from it.
 * - **A payout whose tokens waited** (the second review's H-04,
 *   2026-11-27): the wallet's account couldn't take them, so the payout
 *   moved none of them into it and emitted `TokensWaiting` for as many as
 *   its `PaidOut` names (app/lib/chain/payouts.ts). Nothing the wallet
 *   holds changes; the tokens and what they cost wait (the replay's
 *   `waiting`). **Their claim,** later, is a Token-program transfer out of
 *   the payout vault into one of the wallet's accounts with Bench's
 *   `TokensClaimed` for the wallet, naming that account and that amount:
 *   the payout's tokens arriving, at the cost that waited with them. A
 *   `TokensWaiting` without its `PaidOut`, or a claim of tokens no payout
 *   left waiting in what was read: the history can't be told. Claims pair
 *   with the transfers as payouts do, in the order they ran.
 * - **Anything else** that changed what the wallet holds is the rest: what
 *   the balances moved, less what the swaps and payouts explain. Tokens in
 *   cost nothing and mark the position; tokens out leave at the average
 *   cost, like a sale without proceeds. So a swap of another pool, or one
 *   another payer made into the wallet's account, brings tokens that cost
 *   nothing.
 * - **The rest beside the wallet's own swaps and payouts:** tokens that
 *   came in otherwise beside a buy or a payout, and tokens that left
 *   otherwise beside a sale, change the cost the same in any order. Tokens
 *   that left otherwise beside a buy or a payout, or came in otherwise
 *   beside a sale, can't be told: the balances don't say whether the
 *   swap's tokens arrived in the wallet's accounts or left them at all (a
 *   buy whose tokens went to someone else's account, a sale of someone
 *   else's tokens), or in which order the two moved, and the average cost
 *   hangs on both.
 * - **The order within a transaction:** its swaps and payouts in the order
 *   they ran; the rest that came in before them, the rest that left after
 *   them.
 * - **Rounding:** what stays with the tokens left after a sale is their
 *   share of the cost rounded down, `cost * left / held`. So the cost left
 *   never goes below 0 or above what was paid, a sale of everything leaves
 *   0, and the tokens held never carry more than their exact share: the
 *   sale takes the rounding, less than a lamport each time.
 * - **When the wallet holds none,** nothing is invested and nothing was
 *   received: the next tokens start afresh.
 *
 * **It must add up.** Every account a transaction names must have held,
 * before it, what the replay says it held: one that didn't means a
 * transaction is missing from what was read. A sale or anything that
 * leaves can't take more than is held. And at the end the replay must hold
 * what the page read the accounts to hold now, every token of it in one of
 * those accounts. Otherwise, or where a transaction couldn't be read whole
 * (no instructions, no token balances where a token program ran), or holds
 * a swap or a payout of the wallet's beside tokens that moved the other
 * way (see above), the history can't be told: "invested" is null.
 */

export type TokenCost = {
  /** What the tokens held now cost, in lamports, fees included; null where the history doesn't add up or couldn't be read in full. */
  invested: bigint | null;
  /** Some of the tokens held now came in from elsewhere: they count as costing nothing. */
  received: boolean;
};

/** What is said where the history can't be told: nothing. */
export const UNTOLD: TokenCost = Object.freeze({
  invested: null,
  received: false,
});

/** Whose history of which token is replayed. */
export type CostSubject = {
  wallet: Address;
  mint: Address;
  /** The token's pool, as its launch record names it: a buy or a sale is a swap of this pool. */
  pool: Address;
  /** Bench's program: its own swaps are no trades, and the payouts and their event are its. */
  programId: Address;
  /** The mint's payout vault, `["payout_vault", mint]` of the program (app/lib/chain/payouts.ts: payoutVaultsOf). */
  payoutVault: Address;
  /** The wallet's token accounts of the mint, as the page read them now. */
  accounts: readonly Address[];
};

/** One thing a transaction did to the wallet's tokens. */
export type CostStep =
  /** Bought on the token's pool: the tokens cost the lamports paid, the fee included. */
  | { kind: "buy"; tokens: bigint; lamports: bigint }
  /** Paid out by the trusted sale: the tokens cost what the fill took of the deposit (all of it, before the fill). */
  | { kind: "payout"; tokens: bigint; lamports: bigint }
  /** Paid out by the trusted sale, the tokens waiting in the payout vault: nothing moves, and their cost waits with them. */
  | { kind: "waits"; tokens: bigint; lamports: bigint }
  /** Tokens that waited, claimed into the wallet's account: they cost what waited with them. */
  | { kind: "claim"; tokens: bigint }
  /** Sold on the token's pool: the tokens leave at the average cost. */
  | { kind: "sale"; tokens: bigint }
  /** Came in otherwise: the tokens cost nothing, and the position is marked. */
  | { kind: "in"; tokens: bigint }
  /** Left otherwise: the tokens leave at the average cost, as in a sale. */
  | { kind: "out"; tokens: bigint };

/** What one landed transaction did to what the wallet holds of the token. */
export type CostEffect = {
  /** In the order they are taken in. */
  steps: readonly CostStep[];
  /**
   * What the wallet held of the mint, before and after the transaction, in
   * each account it names, where it names a token program (a node records
   * token balances only then). None where it names no token program: then
   * no token account changed.
   */
  accounts: readonly { address: Address; before: bigint; after: bigint }[];
};

/** Where a replay stands after part of a wallet's history of a token. */
export type CostState = {
  /** The tokens held, in base units. */
  quantity: bigint;
  /** What they cost, in lamports. */
  cost: bigint;
  /** Some of them came in from elsewhere, since the wallet last held none. */
  received: boolean;
  /** What each of the wallet's token accounts of the mint holds, by address: those that hold any. Adds up to `quantity`. */
  held: ReadonlyMap<Address, bigint>;
  /**
   * A trusted sale's payouts whose tokens wait for the wallet in the
   * payout vault (see above): their tokens, and what they cost. Not held,
   * so in neither `quantity` nor `cost`. Absent where none wait.
   */
  waiting?: readonly WaitingCost[];
};

/** Tokens of a payout that wait for the wallet, and what the fill took for them. */
export type WaitingCost = { tokens: bigint; lamports: bigint };

/** Where every replay starts: nothing held. */
export const NOTHING_HELD: CostState = Object.freeze({
  quantity: 0n,
  cost: 0n,
  received: false,
  held: new Map<Address, bigint>(),
});

const NO_EFFECT: CostEffect = Object.freeze({ steps: [], accounts: [] });

/** The token programs: a node records token balances where a transaction names one. */
const TOKEN_PROGRAMS: readonly Address[] = [
  TOKEN_PROGRAM_ADDRESS,
  TOKEN_2022_PROGRAM_ADDRESS,
];

/**
 * What the wallet held of the mint on one side of a transaction, by
 * account; null where the record can't be told (an index the transaction
 * doesn't have, an account recorded twice, an entry without its mint).
 */
function walletAmounts(
  balances: readonly ChainTokenBalance[],
  accountKeys: readonly Address[],
  subject: CostSubject
): Map<Address, bigint> | null {
  const amounts = new Map<Address, bigint>();
  const seen = new Set<Address>();
  for (const { accountIndex, mint, owner, amount } of balances) {
    const address = accountKeys[accountIndex];
    if (!address || seen.has(address) || mint === null) return null;
    seen.add(address);
    if (mint !== subject.mint) continue;
    const wallets =
      owner === null
        ? subject.accounts.includes(address)
        : owner === subject.wallet;
    if (wallets) amounts.set(address, amount);
  }
  return amounts;
}

/** A step with the place among the transaction's instructions of what told it. */
type Placed = { step: CostStep; at: number };

/**
 * What one landed transaction did to what the wallet holds of the token
 * (see above); null where that can't be told.
 */
export function effectOf(
  transaction: ChainTransaction,
  subject: CostSubject
): CostEffect | null {
  if (transaction.failed) return NO_EFFECT;
  const { instructions, accountKeys } = transaction;
  if (!instructions) return null;
  const trades = placedTradesOf(transaction, subject.pool, subject.programId);
  if (!trades) return null;
  const placed: Placed[] = [];
  for (const { trade, at } of trades) {
    if (trade.trader !== subject.wallet) continue;
    placed.push({
      at,
      step:
        trade.side === "buy"
          ? { kind: "buy", tokens: trade.tokens, lamports: trade.lamports }
          : { kind: "sale", tokens: trade.tokens },
    });
  }

  if (!accountKeys.some((key) => TOKEN_PROGRAMS.includes(key))) {
    // No token program ran: no token account changed. A swap or a payout
    // calls one, and a transaction names every program that runs in it.
    return placed.length === 0 ? NO_EFFECT : null;
  }
  const { preTokenBalances, postTokenBalances } = transaction;
  if (!preTokenBalances || !postTokenBalances) return null;
  const before = walletAmounts(preTokenBalances, accountKeys, subject);
  const after = walletAmounts(postTokenBalances, accountKeys, subject);
  if (!before || !after) return null;

  // The payouts into the wallet's accounts and the claims of tokens that
  // waited, each with its event.
  const transfers: { at: number; tokens: bigint; destination: Address }[] = [];
  for (const [at, instruction] of instructions.entries()) {
    const transfer = tokenTransferOf(instruction);
    if (!transfer || transfer.source !== subject.payoutVault) continue;
    const { destination } = transfer;
    if (destination && (before.has(destination) || after.has(destination)))
      transfers.push({ at, tokens: transfer.amount, destination });
  }
  // The wallet's events that move tokens, or would have: an event of 0
  // tokens moves nothing.
  const events = payoutEventsOf(
    transaction.logMessages,
    subject.programId
  ).events.filter(
    (event) =>
      event.mint === subject.mint &&
      event.depositor === subject.wallet &&
      event.tokens > 0n
  );
  // Each `TokensWaiting` goes with a `PaidOut` of as many tokens in the same
  // transaction, which then moved none: its cost waits with them.
  const waited = new Set<number>();
  for (const event of events) {
    if (event.kind !== "tokens_waiting") continue;
    const paid = events.findIndex(
      (other, at) =>
        other.kind === "paid_out" &&
        !waited.has(at) &&
        other.tokens === event.tokens
    );
    if (paid < 0) return null;
    waited.add(paid);
    const { filled, deposit } = events[paid] as Extract<
      (typeof events)[number],
      { kind: "paid_out" }
    >;
    placed.push({
      at: -1,
      step: {
        kind: "waits",
        tokens: event.tokens,
        lamports: filled ?? deposit,
      },
    });
  }
  // What arrived: the other payouts, and the claims, in the order logged.
  const arrived = events.filter(
    (event, at) =>
      (event.kind === "paid_out" && !waited.has(at)) ||
      event.kind === "tokens_claimed"
  );
  if (transfers.length !== arrived.length) return null;
  for (const [k, { at, tokens, destination }] of transfers.entries()) {
    const event = arrived[k];
    if (event.tokens !== tokens) return null;
    if (event.kind === "tokens_claimed") {
      if (event.destination !== destination) return null;
      placed.push({ at, step: { kind: "claim", tokens } });
    } else if (event.kind === "paid_out")
      placed.push({
        at,
        step: {
          kind: "payout",
          tokens,
          lamports: event.filled ?? event.deposit,
        },
      });
  }
  placed.sort((a, b) => a.at - b.at);

  // What the balances moved, and what of it the swaps and payouts explain.
  const accounts: { address: Address; before: bigint; after: bigint }[] = [];
  let moved = 0n;
  for (const address of new Set(accountKeys)) {
    const was = before.get(address) ?? 0n;
    const is = after.get(address) ?? 0n;
    accounts.push({ address, before: was, after: is });
    moved += is - was;
  }
  let explained = 0n;
  for (const { step } of placed)
    explained +=
      step.kind === "sale"
        ? -step.tokens
        : step.kind === "waits"
          ? 0n
          : step.tokens;
  const rest = moved - explained;
  // The rest moving against a swap or a payout of the wallet's: what the
  // swap moved in the wallet's accounts, and when, can't be told.
  const ran = (kind: CostStep["kind"]) =>
    placed.some(({ step }) => step.kind === kind);
  if (rest < 0n && (ran("buy") || ran("payout") || ran("claim"))) return null;
  if (rest > 0n && ran("sale")) return null;

  const steps: CostStep[] = [];
  if (rest > 0n) steps.push({ kind: "in", tokens: rest });
  for (const { step } of placed) steps.push(step);
  if (rest < 0n) steps.push({ kind: "out", tokens: -rest });
  return { steps, accounts };
}

/**
 * The replay after one more transaction; null where it doesn't add up: an
 * account held, before the transaction, another amount than the replay
 * says (a transaction is missing), or more leaves than is held.
 */
export function applyEffect(
  state: CostState,
  effect: CostEffect
): CostState | null {
  for (const { address, before } of effect.accounts)
    if ((state.held.get(address) ?? 0n) !== before) return null;
  let { quantity, cost, received } = state;
  const waiting = [...(state.waiting ?? [])];
  for (const step of effect.steps) {
    if (step.tokens < 0n) return null;
    switch (step.kind) {
      case "buy":
      case "payout":
        quantity += step.tokens;
        cost += step.lamports;
        break;
      case "waits":
        waiting.push({ tokens: step.tokens, lamports: step.lamports });
        break;
      case "claim": {
        // The payout that left these tokens waiting, the oldest first.
        const at = waiting.findIndex(({ tokens }) => tokens === step.tokens);
        if (at < 0) return null;
        const [paid] = waiting.splice(at, 1);
        quantity += step.tokens;
        cost += paid.lamports;
        break;
      }
      case "in":
        quantity += step.tokens;
        received = true;
        break;
      case "sale":
      case "out": {
        if (step.tokens > quantity) return null;
        const left = quantity - step.tokens;
        // What stays is the tokens' share, rounded down (see above).
        cost = quantity === 0n ? 0n : (cost * left) / quantity;
        quantity = left;
        break;
      }
    }
    if (quantity === 0n) {
      cost = 0n;
      received = false;
    }
  }
  const held = new Map(state.held);
  for (const { address, after } of effect.accounts)
    if (after === 0n) held.delete(address);
    else held.set(address, after);
  // The steps move what the balances moved (effectOf builds them so).
  let total = 0n;
  for (const amount of held.values()) total += amount;
  if (total !== quantity) return null;
  return {
    quantity,
    cost,
    received,
    held,
    ...(waiting.length > 0 ? { waiting } : {}),
  };
}

/**
 * What the tokens held now cost, at the end of a replay: the replay must
 * hold what the page read the accounts to hold now (`amount`), every token
 * of it in one of those accounts (`accounts`). Otherwise UNTOLD.
 */
export function costOf(
  state: CostState,
  now: { accounts: readonly Address[]; amount: bigint }
): TokenCost {
  if (state.quantity !== now.amount) return UNTOLD;
  for (const address of state.held.keys())
    if (!now.accounts.includes(address)) return UNTOLD;
  return { invested: state.cost, received: state.received };
}

/**
 * The whole replay over a wallet's history of a token, the oldest first,
 * from nothing held, ending with what the page read the accounts to hold
 * now: for tests, and for anyone who has every transaction in hand.
 */
export function replayCost(
  transactions: readonly ChainTransaction[],
  subject: CostSubject,
  amount: bigint
): TokenCost {
  let state = NOTHING_HELD;
  for (const transaction of transactions) {
    const effect = effectOf(transaction, subject);
    const next = effect && applyEffect(state, effect);
    if (!next) return UNTOLD;
    state = next;
  }
  return costOf(state, { accounts: subject.accounts, amount });
}
