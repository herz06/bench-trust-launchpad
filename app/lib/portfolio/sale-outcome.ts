/**
 * A member's own outcome in a token's trusted sale, once the token has
 * launched (step 15, the bottom-up fill): what of their order the fill took
 * and the tokens it bought, what came back to them in SOL, and the average
 * price of those tokens. Shown on My Portfolio beside the token
 * (app/components/site/portfolio-section.tsx). Read by the member's own
 * browser from the chain, as everything there is: Bench's server learns
 * nothing of it, and nobody else's outcome is read.
 *
 * **Where it is.** The payout names the member's ticket (`["ticket", mint,
 * wallet]`, app/lib/trusted-sale/ticket.ts) and emits `PaidOut` for them
 * (app/lib/chain/payouts.ts). A ticket's list of transactions is short (its
 * deposits, level changes and take-backs, the reveal, the payout, and a
 * refund that waited), and only what landed since the launch can be its
 * payout: the list is read from its newest entry down, the transactions
 * since the launch fetched one by one until the payout's.
 *
 * - **A refund that waits.** A wallet that held too little to take its
 *   refund at the payout gets it later (`claim_refund`): the payout then
 *   says so (`RefundWaiting`), and the claim, newer, that it was paid
 *   (`RefundPaid`).
 * - **Tokens that wait** (the second review's H-04, 2026-11-27). Where the
 *   member's token account of the mint couldn't take the tokens (there was
 *   none, another wallet held it, or it had a delegate or a close
 *   authority), the payout says so (`TokensWaiting`, app/lib/chain/
 *   payouts.ts) and the tokens wait in the payout vault. A claim, newer,
 *   pays them into a clean account of the member's (`TokensClaimed`): the
 *   settle job sends it once there is one. Until then the line says the
 *   tokens are waiting, why, as the page sees the account now (holdings.ts:
 *   WaitingReason), and what the member can do: open the account, or
 *   Revoke a delegate. Another wallet's account, or a close authority,
 *   only a new account of the member's gets round.
 * - **An event from before the fill** (devnet's older launches) bought
 *   with the whole deposit: nothing came back.
 * - **Bounds:** the newest `SALE_OUTCOME_LISTED` entries of the list, and at
 *   most `SALE_OUTCOME_MOST_FETCHED` transactions. Past them, or where a
 *   payout's logs can't be read whole, there is no outcome to show: it is
 *   never guessed.
 *
 * The reader is a parameter (app/lib/portfolio/history.ts), so tests pass
 * their own, and the hook pages it and stops it when the site goes quiet.
 * No server-only code.
 */
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getRefundPaidEventDecoder,
  getRefundWaitingEventDecoder,
  REFUND_PAID_EVENT_DISCRIMINATOR,
  REFUND_WAITING_EVENT_DISCRIMINATOR,
} from "../../generated/bench";
import { paidOutEventsOf, payoutEventsOf } from "../chain/payouts";
import { readProgramData } from "../chain/program-data";
import type { ChainTransaction } from "../chain/transactions";
import { formatSolPrice, formatUsdPrice } from "../money";
import { formatTokens } from "../trade/amounts";
import { findTicketAddress } from "../trusted-sale/ticket";
import type { TokenHistoryReader } from "./history";
import type { HeldWaiting, WaitingReason } from "./holdings";

/** The newest entries of a ticket's list that are read. */
export const SALE_OUTCOME_LISTED = 20;
/** The most transactions fetched for one outcome. */
export const SALE_OUTCOME_MOST_FETCHED = 5;
/**
 * How long before the launch's own time a payout's block time may say it
 * landed: the program's clock and a block's time are both a validator's
 * idea of the time, and may differ a little. Generous: anything newer is
 * fetched, within the bounds.
 */
export const SALE_OUTCOME_CLOCK_SLACK_SECONDS = 600;

/** What the member's order came to. */
export type SaleOutcome = {
  /** Lamports they had in the sale at the close. */
  deposit: bigint;
  /** What the fill took of it: what the tokens cost. */
  filled: bigint;
  /** What came back in SOL. */
  refund: bigint;
  /** Tokens paid, in base units. */
  tokens: bigint;
  /** The refund waits in the ticket until the wallet can take it. */
  refundWaits: boolean;
  /** The tokens wait in the payout vault until a claim pays them into a clean account of the member's. */
  tokensWait: boolean;
};

const isEvent = (bytes: Uint8Array, discriminator: ArrayLike<number>) =>
  bytes.length >= 8 &&
  Array.from(discriminator).every((byte, at) => bytes[at] === byte);

/** Whether the program's logs in `transaction` say `wallet`'s refund of `mint` waits, or was paid. */
function refundsIn(
  transaction: ChainTransaction,
  subject: { mint: Address; wallet: Address; programId: Address }
): { waits: boolean; paid: boolean } {
  const found = { waits: false, paid: false };
  if (!transaction.logMessages) return found;
  const { data } = readProgramData(transaction.logMessages, subject.programId);
  const waiting = getRefundWaitingEventDecoder();
  const paid = getRefundPaidEventDecoder();
  for (const bytes of data) {
    const decoder = isEvent(bytes, REFUND_WAITING_EVENT_DISCRIMINATOR)
      ? waiting
      : isEvent(bytes, REFUND_PAID_EVENT_DISCRIMINATOR)
        ? paid
        : null;
    if (!decoder || bytes.length !== decoder.fixedSize) continue;
    const event = decoder.decode(bytes);
    if (event.mint !== subject.mint || event.depositor !== subject.wallet)
      continue;
    if (decoder === waiting) found.waits = true;
    else found.paid = true;
  }
  return found;
}

/** Whether the program's logs in `transaction` say `wallet`'s tokens of `mint` wait (`TokensWaiting`), or were claimed (`TokensClaimed`). */
function tokensIn(
  transaction: ChainTransaction,
  subject: { mint: Address; wallet: Address; programId: Address }
): { waits: boolean; claimed: boolean } {
  const found = { waits: false, claimed: false };
  const { events } = payoutEventsOf(transaction.logMessages, subject.programId);
  for (const event of events) {
    if (event.mint !== subject.mint || event.depositor !== subject.wallet)
      continue;
    if (event.kind === "tokens_waiting") found.waits = true;
    if (event.kind === "tokens_claimed") found.claimed = true;
  }
  return found;
}

/**
 * The outcome `transaction` holds for `wallet` in `mint`'s sale: its
 * `PaidOut` event for them; null where it holds none, or its logs can't be
 * read whole before one (then whether it holds one can't be told).
 */
export function saleOutcomeIn(
  transaction: ChainTransaction,
  subject: { mint: Address; wallet: Address; programId?: Address }
): Omit<SaleOutcome, "refundWaits" | "tokensWait"> | null {
  if (transaction.failed) return null;
  const programId = subject.programId ?? BENCH_PROGRAM_ADDRESS;
  const { events } = paidOutEventsOf(transaction.logMessages, programId);
  const event = events.find(
    (one) => one.mint === subject.mint && one.depositor === subject.wallet
  );
  if (!event) return null;
  // Before the fill, the whole deposit bought tokens.
  const filled = event.filled ?? event.deposit;
  return {
    deposit: event.deposit,
    filled,
    refund: event.refund ?? 0n,
    tokens: event.tokens,
  };
}

/**
 * `wallet`'s outcome in `mint`'s trusted sale, which launched at
 * `launchedAt` (Unix seconds, the program's clock), from the newest
 * transactions of their ticket (see above); null where none is found within
 * the bounds. A failed request rejects: the hook asks again later.
 */
export async function loadSaleOutcome(
  reader: TokenHistoryReader,
  input: {
    programId: Address;
    mint: Address;
    wallet: Address;
    launchedAt: number;
  }
): Promise<SaleOutcome | null> {
  const subject = {
    mint: input.mint,
    wallet: input.wallet,
    programId: input.programId,
  };
  const ticket = await findTicketAddress(
    input.mint,
    input.wallet,
    input.programId
  );
  const entries = await reader.signatures(ticket, {
    before: null,
    until: null,
    limit: SALE_OUTCOME_LISTED,
  });
  const since = BigInt(
    Math.floor(input.launchedAt) - SALE_OUTCOME_CLOCK_SLACK_SECONDS
  );
  let fetched = 0;
  // A claim of the refund, or of the tokens, newer than the payout.
  let refundPaid = false;
  let tokensClaimed = false;
  for (const entry of entries) {
    // Newest first: everything after this is older than the launch.
    if (entry.blockTime !== null && entry.blockTime < since) break;
    if (entry.failed) continue;
    if (fetched >= SALE_OUTCOME_MOST_FETCHED) break;
    fetched++;
    const transaction = await reader.transaction(entry.signature);
    if (!transaction) continue;
    const outcome = saleOutcomeIn(transaction, subject);
    const refunds = refundsIn(transaction, subject);
    const tokens = tokensIn(transaction, subject);
    if (!outcome) {
      refundPaid ||= refunds.paid;
      tokensClaimed ||= tokens.claimed;
      continue;
    }
    return {
      ...outcome,
      refundWaits: outcome.refund > 0n && refunds.waits && !refundPaid,
      tokensWait: outcome.tokens > 0n && tokens.waits && !tokensClaimed,
    };
  }
  return null;
}

/**
 * The average price of the tokens, per whole token, as a page writes a
 * token's price: dollars at `solUsd` where there is a rate, SOL otherwise;
 * null without tokens.
 */
export function averagePriceLabel(
  outcome: Pick<SaleOutcome, "filled" | "tokens">,
  solUsd: number | null
): string | null {
  if (outcome.tokens <= 0n) return null;
  // Lamports per base unit, times 10^6 base units per token over 10^9
  // lamports per SOL.
  const solPerToken = Number(outcome.filled) / Number(outcome.tokens) / 1_000;
  if (solUsd !== null && Number.isFinite(solUsd) && solUsd > 0)
    return formatUsdPrice(solPerToken * solUsd);
  return formatSolPrice(String(solPerToken));
}

/**
 * What the line says of a sale's tokens that wait for the member, by why
 * they wait as the page sees it now (holdings.ts: WaitingReason); null
 * where that can't be told. What the member can put right: an account
 * that isn't there (they open it, with Open account), and a delegate
 * (Revoke). An account another wallet holds, or one with someone else's
 * close authority, a new account of the member's gets round (Receive in a
 * new account: app/lib/trade/revoke.ts). A wallet that isn't the System
 * Program's any more, nothing here: the program pays it no tokens.
 */
export function tokensWaitingSentence(reason: WaitingReason | null): string {
  switch (reason) {
    case "wallet_not_system":
      return "Your tokens are waiting: your wallet was changed into another kind of account, and Bench can't pay tokens into it while it is one.";
    case "no_account":
      return "Your tokens are waiting: you have no account of this token yet. Open it, and they are paid to you automatically.";
    case "delegate":
      return "Your tokens are waiting: someone else may move tokens out of your account of this token. Revoke that, and they are paid to you automatically.";
    case "close_authority":
      return "Your tokens are waiting: someone else can close your account of this token. Your tokens will go to a new account of yours.";
    case "handed_away":
      return "Your tokens are waiting: your account of this token was handed to another wallet. Your tokens will go to a new account of yours.";
    case "clear":
      return "Your tokens are waiting: your account of this token can take them now, and they are paid to you automatically.";
    case null:
      return "Your tokens are waiting: they are paid to you automatically once your account of this token can take them.";
  }
}

/**
 * The outcome as My Portfolio says it beside the token, with `money`
 * writing lamports as the page does: what bought how many tokens, at what
 * average price, whether they wait and why, and what came back (or comes
 * back, once the wallet can take it). Without an outcome, what waits alone
 * (`waitingSentence`).
 *
 * Whether the tokens wait is what the wallet's ticket says now (`waiting`,
 * holdings.ts: null where it says nothing waits), read every few seconds,
 * where the page has it: the outcome's events are read far less often, and
 * a claim that landed a moment ago (Receive in a new account) isn't among
 * them yet. Without it (`undefined`), the events decide.
 */
export function outcomeSentence(
  outcome: SaleOutcome,
  money: (lamports: bigint) => string,
  solUsd: number | null,
  waiting?: Pick<HeldWaiting, "reason"> | null
): string {
  const back =
    outcome.refund === 0n
      ? ""
      : outcome.refundWaits
        ? ` ${money(outcome.refund)} comes back once your wallet can take it.`
        : ` ${money(outcome.refund)} came back.`;
  const price = averagePriceLabel(outcome, solUsd);
  if (outcome.tokens === 0n || price === null)
    return `Trusted sale: nothing bought.${back}`;
  const wait = waiting === undefined ? outcome.tokensWait : waiting !== null;
  const waits = wait
    ? ` ${tokensWaitingSentence(waiting?.reason ?? null)}`
    : "";
  return `Trusted sale: ${money(outcome.filled)} bought ${formatTokens(outcome.tokens)} tokens, ${price} each on average.${waits}${back}`;
}

/** What My Portfolio says of a sale's tokens that wait, where it has no outcome to say them with. */
export function waitingSentence(
  waiting: Pick<HeldWaiting, "tokens" | "reason">
): string {
  return `Trusted sale: ${formatTokens(waiting.tokens)} tokens. ${tokensWaitingSentence(waiting.reason)}`;
}
