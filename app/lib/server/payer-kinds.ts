/**
 * What Bench's payer pays for members, by kind, what each costs, and how
 * much of each it may pay in a day (the verification round's N-07). No
 * server-only code and no imports: env.ts reads these to check its
 * settings, and payer-budget.ts counts against them.
 *
 * - **A daily total for everyone, and a daily amount per member,** for each
 *   kind, counted in the database for every server together. A day is a
 *   UTC day by the database's clock.
 * - **Never for what protects members' funds:** take-backs, closes, pulls
 *   and a replacement's cancel are paid whatever these say
 *   (docs/creator-withdrawal-model.md: withdrawals can't be blocked). None
 *   of them is a kind here. A close costs Bench its two signatures and,
 *   since 2026-11-30, its fixed priority fee, 110,000 lamports in all
 *   (close-sale-relay.ts: CLOSE_SALE_FEE_LAMPORTS); what bounds a member's
 *   closes is the relay's own limit (close-sale-runtime.ts).
 * - **The settle job has a daily ceiling of its own** (`SETTLE_JOB_KIND`),
 *   on top of its --max-sol per run: what it counts as it signs (fees and
 *   the rent it lends, bench-sender.ts: SpendCap), so that a lying RPC
 *   can't make every run of a day spend its whole --max-sol.
 *
 * The defaults are sized from the docs' expected scale (tokens of 1,000 to
 * 10,000 SOL and more, sales of up to thousands of depositors, members
 * joining by the thousand on a busy day): a day's total several times what
 * a busy day pays, a member's amount several times what one member does in
 * a day. PAYER_BUDGET_SOL and SETTLE_SALES_DAILY_MAX_SOL change them.
 */

/** The kinds of what Bench's payer pays for members. */
export const PAYER_SPEND_KINDS = [
  /** A member's token, opened at their first connection: six accounts' rent, Metaplex's fee, the fee. */
  "token_opening",
  /** A relayed deposit, level changes included: the fee, and a new ticket's rent. */
  "deposit",
  /** An owner's first pull key: its account's rent and the fee. */
  "first_pull_key",
  /** A relayed start of a pull key's replacement: the fee. */
  "pull_key_change",
  /** A relayed claim of an owner's fees: the fee. */
  "fee_claim",
] as const;

export type PayerSpendKind = (typeof PAYER_SPEND_KINDS)[number];

/** The settle job's own kind: its day's total, under SETTLE_SALES_DAILY_MAX_SOL. */
export const SETTLE_JOB_KIND = "settle_job";

export function isPayerSpendKind(value: string): value is PayerSpendKind {
  return (PAYER_SPEND_KINDS as readonly string[]).includes(value);
}

const SOL = 1_000_000_000n;
const LAMPORTS_PER_SIGNATURE = 5_000n;

/**
 * What each kind costs Bench's payer, as measured on devnet
 * (docs/creator-withdrawal-model.md, Who pays): what a relay asks the
 * budget for before its payer signs.
 */
export const PAYER_COSTS = {
  /** 0.0192302 SOL: the token's accounts, Metaplex's fee and the fee (measured 2026-11-09). */
  tokenOpening: 19_230_200n,
  /** A deposit's two signatures and its approval check. */
  depositFee: 3n * LAMPORTS_PER_SIGNATURE,
  /** A new ticket's rent: 121 bytes and 128 of overhead at 5,080 lamports a byte. */
  ticketRent: 1_264_920n,
  /** A pull key's account, 223 bytes and 128 of overhead, and the registration's three signatures. */
  firstPullKey: 1_783_080n + 3n * LAMPORTS_PER_SIGNATURE,
  /** A replacement's start: four signatures, its passkey's and Bench's approval checks among them. */
  pullKeyChange: 4n * LAMPORTS_PER_SIGNATURE,
  /** A claim's two signatures. */
  feeClaim: 2n * LAMPORTS_PER_SIGNATURE,
} as const;

/** A kind's two daily amounts, in lamports. */
export type PayerAllowance = { day: bigint; member: bigint };

/**
 * The defaults, a day's total and a member's amount, and why (each day's
 * total doubled on 2026-11-28, the user: "double the daily caps"; a
 * member's amount as it was):
 * - `token_opening` 20 SOL a day (about 1,040 new tokens), 0.04 SOL a member
 *   (their one token, and a second try that finds it open).
 * - `deposit` 50 SOL a day (about 39,000 first deposits: several sales of
 *   thousands of depositors filling in one day), 0.05 SOL a member (about
 *   39 sales joined in a day, or thousands of level changes). A ticket's
 *   rent comes back when it closes; it is counted all the same.
 * - `first_pull_key` 4 SOL a day (about 2,200 owners reaching their
 *   close), 0.004 SOL a member (one key and one try that failed).
 * - `pull_key_change` 1 SOL a day (50,000 starts), 0.002 SOL a member (100).
 * - `fee_claim` 2 SOL a day (200,000 claims), 0.005 SOL a member (500).
 * At these, a day costs Bench at most 77 SOL through the web paths
 * whatever happens; the payer's balance at go-live is set against it.
 */
export const DEFAULT_PAYER_BUDGET: Readonly<
  Record<PayerSpendKind, PayerAllowance>
> = {
  token_opening: { day: 20n * SOL, member: (4n * SOL) / 100n },
  deposit: { day: 50n * SOL, member: (5n * SOL) / 100n },
  first_pull_key: { day: 4n * SOL, member: (4n * SOL) / 1_000n },
  pull_key_change: { day: SOL, member: (2n * SOL) / 1_000n },
  fee_claim: { day: 2n * SOL, member: (5n * SOL) / 1_000n },
};

/**
 * The settle job's ceiling for a day by default: 40 SOL (decided
 * 2026-11-28 at 20, doubled the same day: "double the daily caps"). At
 * 2 SOL a run it is twenty runs' worth, and a day of launches and
 * payouts for many large sales.
 */
export const DEFAULT_SETTLE_DAILY_MAX_LAMPORTS = 40n * SOL;
