/**
 * The decisions of a trusted sale's page, as plain functions (the page
 * itself is in app/components/site/): who is looking, as far as depositing
 * goes, why a deposit or a take-back can't be made, said before anything
 * is asked of Bench, and what a number without a token is. Bench's server decides all of it again
 * before it approves a deposit (app/lib/server/trusted-sale-access.ts).
 * No server-only code.
 */
import type { KnownPerson } from "../identity/types";
import { typedLamports, type AmountUnit } from "../trade/amounts";

/** The technical minimum per deposit: 0.001 SOL (docs/creator-withdrawal-model.md, Launch reliability 7). The server's own is the one that counts; a test holds the two together. */
export const MIN_DEPOSIT_LAMPORTS = 1_000_000n;

/** Where a sale stands, as its page names it (app/lib/market/types.ts: MarketSale). */
export type SalePhaseName = "open" | "closed" | "lapsed";

/**
 * Who looks at a sale (docs/connections-and-approvals.md, section 1: only
 * the owner's connections can deposit):
 * - `visitor`: nobody is signed in;
 * - `owner`: the sale is the member's own;
 * - `connection`: the member is connected with the owner: they may deposit;
 * - `invited`: the owner has invited the member, who hasn't accepted yet;
 * - `stranger`: anyone else. `ownerKnown` says whether the page may show
 *   who the owner is (they are public), so that it can point to them.
 */
export type SaleViewer =
  | { kind: "visitor" }
  | { kind: "owner" }
  | { kind: "connection" }
  | { kind: "invited" }
  | { kind: "stranger"; ownerKnown: boolean };

export function saleViewerOf(input: {
  /** The signed-in member's own token number; null if nobody is signed in. */
  myTokenNumber: number | null;
  /** The sale's token number. */
  number: number;
  /** The token's owner as the lists of people give them to this viewer; undefined if they may not see who it is. */
  owner: KnownPerson | undefined;
}): SaleViewer {
  const { myTokenNumber, number, owner } = input;
  if (myTokenNumber === null) return { kind: "visitor" };
  // The member's own number is theirs whatever a list says.
  if (myTokenNumber === number || owner?.relation === "self")
    return { kind: "owner" };
  if (owner?.relation === "connection") return { kind: "connection" };
  if (owner?.relation === "invited_you") return { kind: "invited" };
  return { kind: "stranger", ownerKnown: owner !== undefined };
}

export type DepositRefusalCode =
  | "sale_closed"
  | "no_amount"
  | "not_an_amount"
  | "below_minimum"
  | "more_than_wallet"
  | "leaves_too_little";

export type DepositRefusal = { code: DepositRefusalCode; message: string };

/**
 * Why a deposit of `lamports` can't be made; null if it can.
 *
 * Bench pays the transaction's fee and the ticket's rent, so the wallet
 * needs the amount and nothing else. What stays in it must be nothing or
 * at least the wallet's own rent minimum: the network refuses a wallet left
 * with less.
 */
export function depositRefusal(input: {
  phase: SalePhaseName;
  /** Whether anything was typed, and the lamports it stands for; null if it is no amount. */
  typed: boolean;
  lamports: bigint | null;
  walletLamports: bigint;
  /** What the cluster asks a wallet to hold. */
  walletMinimum: bigint;
  /** How an amount of SOL is written. */
  money(lamports: bigint): string;
}): DepositRefusal | null {
  const { phase, typed, lamports, walletLamports, walletMinimum, money } =
    input;
  if (phase === "closed")
    return {
      code: "sale_closed",
      message:
        "The owner has closed this trusted sale. The token is launching, and nothing can be deposited now.",
    };
  if (!typed) return { code: "no_amount", message: "Enter an amount." };
  if (lamports === null)
    return { code: "not_an_amount", message: "That isn't an amount." };
  if (lamports < MIN_DEPOSIT_LAMPORTS)
    return {
      code: "below_minimum",
      message: `A deposit is at least ${money(MIN_DEPOSIT_LAMPORTS)}.`,
    };
  if (lamports > walletLamports)
    return {
      code: "more_than_wallet",
      message: `Not enough SOL. You have ${money(walletLamports)} in your wallet.`,
    };
  const left = walletLamports - lamports;
  if (left > 0n && left < walletMinimum) {
    const most = walletLamports - walletMinimum;
    return {
      code: "leaves_too_little",
      message:
        most >= MIN_DEPOSIT_LAMPORTS
          ? `That would leave ${money(left)} in your wallet, less than the ${money(walletMinimum)} the network asks a wallet to hold. Deposit up to ${money(most)}, or everything.`
          : `That would leave ${money(left)} in your wallet, less than the ${money(walletMinimum)} the network asks a wallet to hold. Deposit everything, or less.`,
    };
  }
  return null;
}

/**
 * What the deposit box works out from its form: the lamports a deposit
 * would move, and why it can't be made (`depositRefusal`); null where it
 * can. Amounts are typed in dollars where Bench has a rate and in SOL
 * where it hasn't, as in the trade box (app/lib/trade/amounts.ts). `all`
 * stands for the whole wallet, to the lamport: typed, it couldn't be hit.
 */
export function depositPlan(input: {
  phase: SalePhaseName;
  form: { text: string; unit: AmountUnit; all: boolean };
  /** Dollars per SOL; null without a rate. */
  solUsd: number | null;
  walletLamports: bigint;
  walletMinimum: bigint;
  money(lamports: bigint): string;
}): { lamports: bigint | null; refusal: DepositRefusal | null } {
  const { phase, form, solUsd, walletLamports, walletMinimum, money } = input;
  const lamports = form.all
    ? walletLamports
    : typedLamports(form.text, form.unit, solUsd);
  return {
    lamports,
    refusal: depositRefusal({
      phase,
      typed: form.all || form.text.trim() !== "",
      lamports,
      walletLamports,
      walletMinimum,
      money,
    }),
  };
}

/**
 * What a token's page says for a number Bench's server knows no token of:
 * the chain has none, or had none when the server last read its list (a
 * minute ago at the most).
 * - `opening`: a token is being opened for this number: its owner has a
 *   connection, and a member's token is opened at their first one. A
 *   viewer can know that of themselves and of their own connections.
 * - `own_unopened`: the viewer's own number, before their first connection.
 * - `none`: nothing the viewer may know says that a token is on its way.
 */
export type NotOpened = "opening" | "own_unopened" | "none";

export function notOpenedOf(input: {
  /** The signed-in member's own token number; null if nobody is signed in. */
  myTokenNumber: number | null;
  /** The number the page was asked for. */
  number: number;
  /** The person with this number as the lists of people give them to this viewer; undefined if they may not see who it is. */
  person: KnownPerson | undefined;
  /** Whether the viewer is connected with anyone. */
  haveConnection: boolean;
}): NotOpened {
  const { myTokenNumber, number, person, haveConnection } = input;
  if (myTokenNumber === null) return "none";
  if (myTokenNumber === number)
    return haveConnection ? "opening" : "own_unopened";
  return person?.relation === "connection" ? "opening" : "none";
}

/** Whether a member can take their deposit back now: there is one, and the sale isn't closed for its launch. */
export function mayTakeBack(input: {
  phase: SalePhaseName;
  deposit: bigint;
}): boolean {
  return input.deposit > 0n && input.phase !== "closed";
}

/**
 * What a depositor reads before every deposit
 * (docs/creator-withdrawal-model.md, Presale and launch 6: "use this
 * wording").
 */
export const DEPOSIT_DISCLOSURE =
  "Your SOL is used to buy at launch. You can take it back until the owner closes the trusted sale. The creator can withdraw all SOL in the pool right after launch, which drops the price to near zero. You keep your tokens.";

/** A participant's share of what is committed, as a list writes it: one decimal, "<0.1%" for less. */
export function shareLabel(lamports: bigint, total: bigint): string {
  if (total <= 0n || lamports <= 0n) return "0%";
  const tenths = (lamports * 1000n) / total;
  if (tenths === 0n) return "<0.1%";
  if (tenths >= 1000n) return "100%";
  return `${tenths / 10n}.${tenths % 10n}%`;
}
