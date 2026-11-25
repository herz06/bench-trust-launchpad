import type { Address } from "@solana/kit";
import fc from "fast-check";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { TRUNCATED } from "../chain/test-runtime";
import { UNTOLD, type CostSubject, type TokenCost } from "./cost";
import {
  ACCOUNT,
  addressOf,
  createAccountRan,
  MINT,
  own,
  paidOutLine,
  PAYOUT_VAULT,
  payoutRan,
  POOL,
  SECOND_ACCOUNT,
  STRANGER,
  STRANGERS_ACCOUNT,
  TestChain,
  tradeTop,
  transferRan,
  WALLET,
  type Made,
  type Move,
  type Top,
} from "./test-history";

/**
 * Random histories of a member's tokens for the property tests of what
 * they cost (cost.ts, load-costs.ts, history.ts): what the member and
 * strangers do, landed on the made-up chain of test-history.ts (real bytes:
 * DLMM Pro's swaps, Bench's payouts with their event, the Token program's
 * transfers), and an independent reference of what the tokens held cost,
 * worked out from the actions themselves, never from a transaction
 * (docs/docs-index.md, step 9, part 8, "Invested"):
 * - a buy costs what was paid, the fee included; a payout costs the
 *   deposit; tokens in from elsewhere cost nothing and mark the position;
 * - a sale, and tokens out otherwise, leave `cost * left / held`, rounded
 *   down; nothing held is nothing invested and nothing received;
 * - tokens out beside a buy, or in beside a sale, in one transaction can't
 *   be told; nor a payout whose event was cut off with the logs. From then
 *   on nothing is told.
 *
 * Test-only: no module of the app imports this.
 */

/** A stranger's account with a history from before anything the wallet did (handInOld). */
const OLD_ACCOUNT = addressOf(4, 8);

/** The wallet's own token accounts of the mint, by slot: those a step names. */
const WALLET_SLOTS: readonly Address[] = [
  ACCOUNT,
  SECOND_ACCOUNT,
  addressOf(4, 7),
];

/** One thing that happens, as generated: amounts, and shares (in thousandths) of what an account holds. */
export type Step =
  | { kind: "buy"; slot: number; tokens: bigint; lamports: bigint }
  | {
      kind: "sell";
      slot: number;
      share: number;
      lamports: bigint;
      close: boolean;
    }
  | {
      kind: "payout";
      slot: number;
      tokens: bigint;
      deposit: bigint;
      cut: number | null;
      /** Other depositors paid in the same batch, and the wallet's place among them. */
      others: number;
      place: number;
      /** The wallet's event names this many tokens more (or fewer) than its transfer moved: never so on the chain. */
      misstated: bigint | null;
    }
  | { kind: "receive"; slot: number; tokens: bigint }
  | { kind: "send"; slot: number; share: number }
  | { kind: "move"; slot: number; to: number; share: number }
  | { kind: "strangerBuysInto"; slot: number; tokens: bigint; lamports: bigint }
  | { kind: "handIn"; tokens: bigint }
  /** The stranger's account with a history from before anything the wallet did, handed to the wallet. */
  | { kind: "handInOld" }
  | { kind: "handOut"; slot: number }
  | { kind: "failedBuy"; slot: number; tokens: bigint; lamports: bigint }
  | {
      kind: "roundTrip";
      slot: number;
      tokens: bigint;
      lamports: bigint;
      share: number;
    }
  | {
      kind: "receiveAndBuy";
      slot: number;
      received: bigint;
      tokens: bigint;
      lamports: bigint;
    }
  | {
      kind: "sellAndSend";
      slot: number;
      share: number;
      sent: number;
      lamports: bigint;
    }
  | {
      kind: "buyAndSend";
      slot: number;
      tokens: bigint;
      lamports: bigint;
      share: number;
    }
  | {
      kind: "sellAndReceive";
      slot: number;
      share: number;
      received: bigint;
      lamports: bigint;
    };

/** A step, and whether it lands in the same slot as the one before. */
export type Planned = { step: Step; sameSlot: boolean; finalized: boolean };

const tokensArb = fc.oneof(
  fc.bigInt({ min: 1n, max: 1_000n }),
  fc.bigInt({ min: 1n, max: 10n ** 12n })
);
const lamportsArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 1_000n }),
  fc.bigInt({ min: 1n, max: 10n ** 12n })
);
const slotArb = fc.integer({ min: 0, max: 2 });
const shareArb = fc.integer({ min: 1, max: 1_000 });

export const stepArb: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant("buy" as const),
      slot: slotArb,
      tokens: tokensArb,
      lamports: lamportsArb,
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      kind: fc.constant("sell" as const),
      slot: slotArb,
      share: shareArb,
      lamports: lamportsArb,
      close: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("payout" as const),
      slot: slotArb,
      tokens: fc.oneof(fc.constant(0n), tokensArb),
      deposit: lamportsArb,
      cut: fc.option(fc.nat(), { nil: null, freq: 4 }),
      others: fc.integer({ min: 0, max: 2 }),
      place: fc.nat(2),
      misstated: fc.option(
        fc.oneof(
          fc.bigInt({ min: -1_000n, max: -1n }),
          fc.bigInt({ min: 1n, max: 1_000n })
        ),
        { nil: null, freq: 6 }
      ),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("receive" as const),
      slot: slotArb,
      tokens: tokensArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("send" as const),
      slot: slotArb,
      share: shareArb,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("move" as const),
      slot: slotArb,
      to: slotArb,
      share: shareArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("strangerBuysInto" as const),
      slot: slotArb,
      tokens: tokensArb,
      lamports: lamportsArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("handIn" as const),
      tokens: tokensArb,
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "handInOld" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("handOut" as const),
      slot: slotArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("failedBuy" as const),
      slot: slotArb,
      tokens: tokensArb,
      lamports: lamportsArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("roundTrip" as const),
      slot: slotArb,
      tokens: tokensArb,
      lamports: lamportsArb,
      share: shareArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("receiveAndBuy" as const),
      slot: slotArb,
      received: tokensArb,
      tokens: tokensArb,
      lamports: lamportsArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("sellAndSend" as const),
      slot: slotArb,
      share: fc.integer({ min: 1, max: 500 }),
      sent: fc.integer({ min: 1, max: 500 }),
      lamports: lamportsArb,
    }),
  },
  // The two that can't be told.
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("buyAndSend" as const),
      slot: slotArb,
      tokens: tokensArb,
      lamports: lamportsArb,
      share: shareArb,
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("sellAndReceive" as const),
      slot: slotArb,
      share: shareArb,
      received: tokensArb,
      lamports: lamportsArb,
    }),
  }
);

/** Plans whose steps sometimes share a slot, and whose newest steps sometimes aren't final yet. */
export const plansArb = (most: number): fc.Arbitrary<Planned[]> =>
  fc.array(
    fc.record({
      step: stepArb,
      sameSlot: fc.oneof(
        { weight: 4, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) }
      ),
      finalized: fc.oneof(
        { weight: 6, arbitrary: fc.constant(true) },
        { weight: 1, arbitrary: fc.constant(false) }
      ),
    }),
    { minLength: 1, maxLength: most }
  );

/** The reference: what the tokens held cost, from the actions alone. */
export type Reference = {
  quantity: bigint;
  cost: bigint;
  received: boolean;
  /** Something happened that can't be told: nothing is told from then on. */
  untold: boolean;
  /** What was paid for the tokens since the wallet last held none: the cost never exceeds it. */
  paid: bigint;
};

/** A ledger: the chain, what happened on it, and the reference cost. */
export class Ledger {
  readonly chain = new TestChain();
  readonly reference: Reference = {
    quantity: 0n,
    cost: 0n,
    received: false,
    untold: false,
    paid: 0n,
  };
  /** The wallet's account slots: the three, and the accounts handed to it. */
  private readonly slots: Address[] = [...WALLET_SLOTS];
  /** Every account the wallet has owned, in the order it first did. */
  readonly ever: Address[] = [];
  /** Each landed transaction's signature, with the reference right after it. */
  readonly landed: { signature: string; reference: Reference }[] = [];
  private handIns = 0;

  constructor() {
    // A stranger's account with tokens to send from, bought before anything the wallet did.
    this.chain.buy({
      trader: STRANGER,
      account: STRANGERS_ACCOUNT,
      lamports: 1n,
      tokens: 10n ** 15n,
    });
    // Another of the stranger's, with a history of its own, which a step
    // may hand to the wallet later.
    this.chain.buy({
      trader: STRANGER,
      account: OLD_ACCOUNT,
      lamports: 1n,
      tokens: 500n,
    });
    this.chain.transfer(OLD_ACCOUNT, STRANGERS_ACCOUNT, 100n);
  }

  private owned(account: Address) {
    return this.chain.tokens.get(account)?.owner === WALLET;
  }
  /** An account the wallet may use: its own, or one nothing lives at yet. */
  private usable(account: Address) {
    return !this.chain.tokens.has(account) || this.owned(account);
  }
  private slot(at: number): Address {
    return this.slots[at % this.slots.length];
  }
  private remember(account: Address) {
    if (!this.ever.includes(account)) this.ever.push(account);
  }
  private create(
    account: Address,
    payer: Address = WALLET
  ): { tops: Top[]; moves: Move[] } {
    if (this.chain.tokens.has(account)) return { tops: [], moves: [] };
    this.remember(account);
    return {
      tops: own(createAccountRan(WALLET, account, payer)),
      moves: [{ kind: "create", account, owner: WALLET }],
    };
  }
  private shareOf(amount: bigint, share: number) {
    const part = (amount * BigInt(share)) / 1_000n;
    return part > 0n ? part : 1n;
  }

  // ------------------------------------------------------------ the reference
  private bought(tokens: bigint, lamports: bigint) {
    const r = this.reference;
    r.quantity += tokens;
    r.cost += lamports;
    r.paid += lamports;
  }
  private cameIn(tokens: bigint) {
    if (tokens === 0n) return;
    this.reference.quantity += tokens;
    this.reference.received = true;
  }
  private left(tokens: bigint) {
    const r = this.reference;
    if (tokens === 0n) return;
    r.cost = (r.cost * (r.quantity - tokens)) / r.quantity;
    r.quantity -= tokens;
    if (r.quantity === 0n) {
      r.cost = 0n;
      r.received = false;
      r.paid = 0n;
    }
  }

  /** The wallet's accounts of the mint now, and what they hold: what a page reads. */
  now(): { accounts: Address[]; amount: bigint } {
    const accounts = this.ever.filter(
      (account) => this.chain.tokens.has(account) && this.owned(account)
    );
    return {
      accounts,
      amount: accounts.reduce(
        (sum, account) => sum + this.chain.balance(account),
        0n
      ),
    };
  }

  /** What the replay is about, for the wallet's accounts now. */
  subject(payoutVault: Address = PAYOUT_VAULT): CostSubject {
    return {
      wallet: WALLET,
      mint: MINT,
      pool: POOL,
      programId: BENCH_PROGRAM_ADDRESS,
      payoutVault,
      accounts: this.now().accounts,
    };
  }

  /** What the reference says the tokens held now cost. */
  expected(): TokenCost {
    const r = this.reference;
    return r.untold ? UNTOLD : { invested: r.cost, received: r.received };
  }

  /** Lands what `planned` stands for, where the chain lets it happen; nothing where it doesn't. */
  play(planned: Planned) {
    // Worked out as each transaction lands: "the same slot" is the slot of
    // the transaction landed last, also inside a step that lands two.
    const made = (): Partial<Made> => ({
      ...(planned.sameSlot ? { slot: this.chain.slot } : {}),
      finalized: planned.finalized,
    });
    const signature = this.land(planned.step, made);
    if (signature)
      this.landed.push({ signature, reference: { ...this.reference } });
  }

  private land(step: Step, made: () => Partial<Made>): string | null {
    const chain = this.chain;
    const r = this.reference;
    switch (step.kind) {
      case "buy": {
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        this.remember(account);
        const signature = chain.buy(
          {
            trader: WALLET,
            account,
            tokens: step.tokens,
            lamports: step.lamports,
          },
          made()
        );
        this.bought(step.tokens, step.lamports);
        return signature;
      }
      case "sell": {
        const account = this.slot(step.slot);
        const held = chain.balance(account);
        if (!this.owned(account) || held === 0n) return null;
        const tokens = this.shareOf(held, step.share);
        const signature = chain.sell(
          { trader: WALLET, account, tokens, lamports: step.lamports },
          { ...made(), close: step.close && tokens === held }
        );
        this.left(tokens);
        return signature;
      }
      case "payout": {
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        this.remember(account);
        const theirs = {
          wallet: WALLET,
          account,
          deposit: step.deposit,
          tokens: step.tokens,
        };
        // Other depositors of the batch, paid into their own accounts.
        const others = Array.from({ length: step.others }, (_, at) => ({
          wallet: addressOf(3, 10 + at),
          account: addressOf(4, 60 + at),
          deposit: 3n + BigInt(at),
          tokens: 7n + BigInt(at),
        }));
        const tickets = [...others];
        tickets.splice(step.place % (others.length + 1), 0, theirs);
        // What the logs say: the wallet's event as it is, or misstated.
        const said =
          step.misstated === null
            ? tickets
            : tickets.map((ticket) =>
                ticket === theirs
                  ? {
                      ...ticket,
                      tokens:
                        ticket.tokens + step.misstated! < 0n
                          ? ticket.tokens + 1n
                          : ticket.tokens + step.misstated!,
                    }
                  : ticket
              );
        const { logs } = payoutRan(said);
        // The runtime stopped keeping the logs after `kept` lines, or kept them all.
        const kept =
          step.cut === null ? logs.length : step.cut % (logs.length + 1);
        const signature = chain.payout(tickets, {
          ...made(),
          logs:
            kept === logs.length ? logs : [...logs.slice(0, kept), TRUNCATED],
        });
        const event = said.find((ticket) => ticket.wallet === WALLET)!;
        const eventAt = logs.indexOf(paidOutLine(event));
        if (step.tokens > 0n) this.bought(step.tokens, step.deposit);
        // The transfer into the wallet's account goes with the wallet's
        // event that paid tokens, as far as the logs were kept: one without
        // the other, or the two naming other amounts, can't be told.
        const transfer = step.tokens > 0n;
        const eventRead = eventAt < kept && event.tokens > 0n;
        if (
          transfer !== eventRead ||
          (transfer && event.tokens !== step.tokens)
        )
          r.untold = true;
        return signature;
      }
      case "receive": {
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        const create = chain.tokens.has(account) ? undefined : WALLET;
        this.remember(account);
        const signature = chain.transfer(
          STRANGERS_ACCOUNT,
          account,
          step.tokens,
          { ...made(), create }
        );
        this.cameIn(step.tokens);
        return signature;
      }
      case "send": {
        const account = this.slot(step.slot);
        const held = chain.balance(account);
        if (!this.owned(account) || held === 0n) return null;
        const tokens = this.shareOf(held, step.share);
        const signature = chain.transfer(
          account,
          STRANGERS_ACCOUNT,
          tokens,
          made()
        );
        this.left(tokens);
        return signature;
      }
      case "move": {
        const from = this.slot(step.slot);
        const to = this.slot(step.to);
        const held = chain.balance(from);
        if (from === to || !this.owned(from) || held === 0n || !this.usable(to))
          return null;
        const create = chain.tokens.has(to) ? undefined : WALLET;
        this.remember(to);
        return chain.transfer(from, to, this.shareOf(held, step.share), {
          ...made(),
          create,
        });
      }
      case "strangerBuysInto": {
        const account = this.slot(step.slot);
        if (!chain.tokens.has(account) || !this.owned(account)) return null;
        const signature = chain.buy(
          {
            trader: STRANGER,
            account,
            tokens: step.tokens,
            lamports: step.lamports,
          },
          made()
        );
        this.cameIn(step.tokens);
        return signature;
      }
      case "handIn": {
        // A stranger's account with tokens in it, handed to the wallet.
        const account = addressOf(4, 30 + this.handIns++);
        chain.buy({
          trader: STRANGER,
          account,
          tokens: step.tokens,
          lamports: 1n,
        });
        const signature = chain.handOver(account, WALLET, made());
        this.slots.push(account);
        this.remember(account);
        this.cameIn(step.tokens);
        return signature;
      }
      case "handInOld": {
        if (this.owned(OLD_ACCOUNT) || this.slots.includes(OLD_ACCOUNT))
          return null;
        const held = chain.balance(OLD_ACCOUNT);
        const signature = chain.handOver(OLD_ACCOUNT, WALLET, made());
        this.slots.push(OLD_ACCOUNT);
        this.remember(OLD_ACCOUNT);
        this.cameIn(held);
        return signature;
      }
      case "handOut": {
        const account = this.slot(step.slot);
        if (!chain.tokens.has(account) || !this.owned(account)) return null;
        const held = chain.balance(account);
        const signature = chain.handOver(account, STRANGER, made());
        this.left(held);
        return signature;
      }
      case "failedBuy": {
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        this.remember(account);
        return chain.buy(
          {
            trader: WALLET,
            account,
            tokens: step.tokens,
            lamports: step.lamports,
          },
          { ...made(), failed: true }
        );
      }
      case "roundTrip": {
        // A buy and a sale of part of what is then held, in one transaction.
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        const { tops, moves } = this.create(account);
        const held = chain.balance(account) + step.tokens;
        const sold = this.shareOf(held, step.share);
        const vault = chain.reserve(MINT);
        const signature = chain.land({
          payer: WALLET,
          instructions: [
            ...tops,
            tradeTop({
              side: "buy",
              trader: WALLET,
              account,
              tokens: step.tokens,
              lamports: step.lamports,
            }),
            tradeTop({
              side: "sell",
              trader: WALLET,
              account,
              tokens: sold,
              lamports: 5n,
            }),
          ],
          moves: [
            ...moves,
            { kind: "move", from: vault, to: account, amount: step.tokens },
            { kind: "move", from: account, to: vault, amount: sold },
          ],
          ...made(),
        });
        this.bought(step.tokens, step.lamports);
        this.left(sold);
        return signature;
      }
      case "receiveAndBuy": {
        // Tokens from a stranger and a buy, in one transaction: in before the buy.
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        const { tops, moves } = this.create(account);
        const signature = chain.land({
          payer: WALLET,
          instructions: [
            ...tops,
            ...own(
              transferRan(STRANGERS_ACCOUNT, account, step.received, STRANGER)
            ),
            tradeTop({
              side: "buy",
              trader: WALLET,
              account,
              tokens: step.tokens,
              lamports: step.lamports,
            }),
          ],
          moves: [
            ...moves,
            {
              kind: "move",
              from: STRANGERS_ACCOUNT,
              to: account,
              amount: step.received,
            },
            {
              kind: "move",
              from: chain.reserve(MINT),
              to: account,
              amount: step.tokens,
            },
          ],
          ...made(),
        });
        this.cameIn(step.received);
        this.bought(step.tokens, step.lamports);
        return signature;
      }
      case "sellAndSend": {
        // A sale and tokens sent away, in one transaction: out after the sale.
        const account = this.slot(step.slot);
        const held = chain.balance(account);
        if (!this.owned(account) || held < 2n) return null;
        const sold = this.shareOf(held, step.share);
        const sent = this.shareOf(held - sold, step.sent);
        if (sold + sent > held) return null;
        const signature = chain.land({
          payer: WALLET,
          instructions: [
            tradeTop({
              side: "sell",
              trader: WALLET,
              account,
              tokens: sold,
              lamports: step.lamports,
            }),
            ...own(transferRan(account, STRANGERS_ACCOUNT, sent, WALLET)),
          ],
          moves: [
            {
              kind: "move",
              from: account,
              to: chain.reserve(MINT),
              amount: sold,
            },
            {
              kind: "move",
              from: account,
              to: STRANGERS_ACCOUNT,
              amount: sent,
            },
          ],
          ...made(),
        });
        this.left(sold);
        this.left(sent);
        return signature;
      }
      case "buyAndSend": {
        // A buy, and tokens leaving the same account otherwise: can't be told.
        const account = this.slot(step.slot);
        if (!this.usable(account)) return null;
        const { tops, moves } = this.create(account);
        const sent = this.shareOf(
          chain.balance(account) + step.tokens,
          step.share
        );
        const signature = chain.land({
          payer: WALLET,
          instructions: [
            ...tops,
            tradeTop({
              side: "buy",
              trader: WALLET,
              account,
              tokens: step.tokens,
              lamports: step.lamports,
            }),
            ...own(transferRan(account, STRANGERS_ACCOUNT, sent, WALLET)),
          ],
          moves: [
            ...moves,
            {
              kind: "move",
              from: chain.reserve(MINT),
              to: account,
              amount: step.tokens,
            },
            {
              kind: "move",
              from: account,
              to: STRANGERS_ACCOUNT,
              amount: sent,
            },
          ],
          ...made(),
        });
        this.bought(step.tokens, step.lamports);
        this.left(sent);
        r.untold = true;
        return signature;
      }
      case "sellAndReceive": {
        // A sale, and tokens coming in otherwise: can't be told.
        const account = this.slot(step.slot);
        const held = chain.balance(account);
        if (!this.owned(account) || held === 0n) return null;
        const sold = this.shareOf(held, step.share);
        const signature = chain.land({
          payer: WALLET,
          instructions: [
            tradeTop({
              side: "sell",
              trader: WALLET,
              account,
              tokens: sold,
              lamports: step.lamports,
            }),
            ...own(
              transferRan(STRANGERS_ACCOUNT, account, step.received, STRANGER)
            ),
          ],
          moves: [
            {
              kind: "move",
              from: account,
              to: chain.reserve(MINT),
              amount: sold,
            },
            {
              kind: "move",
              from: STRANGERS_ACCOUNT,
              to: account,
              amount: step.received,
            },
          ],
          ...made(),
        });
        this.left(sold);
        this.cameIn(step.received);
        r.untold = true;
        return signature;
      }
    }
  }
}

/** A ledger with every planned step played. */
export function ledgerOf(plans: readonly Planned[]): Ledger {
  const ledger = new Ledger();
  for (const planned of plans) ledger.play(planned);
  return ledger;
}
