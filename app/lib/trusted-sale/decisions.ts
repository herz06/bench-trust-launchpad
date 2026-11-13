/**
 * The decisions of a trusted sale's page, as plain functions (the page
 * itself is in app/components/site/): who is looking, as far as depositing
 * goes, why a deposit or a take-back can't be made, said before anything
 * is asked of Bench, and what a number without a token is. Bench's server decides all of it again
 * before it approves a deposit (app/lib/server/trusted-sale-access.ts).
 * No server-only code.
 */
import type { KnownPerson } from "../identity/types";
import { lamportsMostTypeable, lamportsRounded } from "../money";
import {
  commaInAmount,
  typedLamports,
  type AmountUnit,
} from "../trade/amounts";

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
 * How a refusal writes an amount: rounded the way that keeps what it says
 * true. A least amount is rounded up and a most amount down, so that typing
 * what the sentence names is never refused by the same sentence (with
 * dollars, a cent is coarser than a lamport).
 */
export type AmountWords = {
  /** A least amount: rounded up. */
  atLeast(lamports: bigint): string;
  /** A most amount: rounded down. */
  atMost(lamports: bigint): string;
  /**
   * The largest amount a member can type that stands for no more than
   * `lamports` once typed back, written the way `atMost` writes amounts, and
   * the lamports it stands for (money.ts: lamportsMostTypeable). With dollars a cent is
   * coarser than a lamport: that can be less than `lamports`, and less than
   * any deposit.
   */
  mostTypeable(lamports: bigint): { text: string; lamports: bigint };
};

/** The deposit box's words: dollars at `solUsd` to the cent, or SOL to the lamport without a rate (money.ts). */
export function depositWords(solUsd: number | null): AmountWords {
  return {
    atLeast: (lamports) => lamportsRounded(lamports, solUsd, "up"),
    atMost: (lamports) => lamportsRounded(lamports, solUsd, "down"),
    mostTypeable: (lamports) => lamportsMostTypeable(lamports, solUsd),
  };
}

/**
 * Why a deposit of `lamports` can't be made; null if it can.
 *
 * Bench pays the transaction's fee and the ticket's rent, so the wallet
 * needs the amount and nothing else. What stays in it must be nothing or
 * at least the wallet's own rent minimum: the network refuses a wallet left
 * with less. So where everything less than the whole wallet would leave too
 * little, only the whole wallet can go.
 */
export function depositRefusal(input: {
  phase: SalePhaseName;
  /** Whether anything was typed, and the lamports it stands for; null if it is no amount. */
  typed: boolean;
  lamports: bigint | null;
  walletLamports: bigint;
  /** What the cluster asks a wallet to hold. */
  walletMinimum: bigint;
  words: AmountWords;
}): DepositRefusal | null {
  const { phase, typed, lamports, walletLamports, walletMinimum, words } =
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
      message: `A deposit is at least ${words.atLeast(MIN_DEPOSIT_LAMPORTS)}.`,
    };
  // Something is never written as nothing: an amount the words write as
  // they write 0 (in dollars, below a cent) is "less than" the least amount
  // they write.
  const held = (amount: bigint) =>
    amount > 0n && words.atMost(amount) === words.atMost(0n)
      ? `less than ${words.atLeast(1n)}`
      : words.atMost(amount);
  if (lamports > walletLamports)
    return {
      code: "more_than_wallet",
      message: `Not enough SOL. You have ${held(walletLamports)} in your wallet.`,
    };
  const left = walletLamports - lamports;
  if (left > 0n && left < walletMinimum) {
    const most = walletLamports - walletMinimum;
    const leaves = held(left);
    const why = `That would leave ${leaves} in your wallet, less than the ${words.atLeast(walletMinimum)} the network asks a wallet to hold.`;
    // "Up to" names the largest amount that can be typed, and only where
    // that is a deposit: in whole cents, typed back, it can fall below the
    // minimum even where the most itself is above it.
    if (most < MIN_DEPOSIT_LAMPORTS)
      return {
        code: "leaves_too_little",
        message: `${why} Only all of it can go: press Max.`,
      };
    const typeable = words.mostTypeable(most);
    return {
      code: "leaves_too_little",
      message:
        typeable.lamports >= MIN_DEPOSIT_LAMPORTS
          ? `${why} Deposit up to ${typeable.text}, or everything.`
          : `${why} No amount in whole cents fits: press Max to deposit all of it.`,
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
  words: AmountWords;
}): { lamports: bigint | null; refusal: DepositRefusal | null } {
  const { phase, form, solUsd, walletLamports, walletMinimum, words } = input;
  const lamports = form.all
    ? walletLamports
    : typedLamports(form.text, form.unit, solUsd);
  const refusal = depositRefusal({
    phase,
    typed: form.all || form.text.trim() !== "",
    lamports,
    walletLamports,
    walletMinimum,
    words,
  });
  // Typed text with a comma: why it isn't an amount (trade/amounts.ts).
  const comma =
    refusal?.code === "not_an_amount"
      ? commaInAmount(form.text, form.unit)
      : null;
  return {
    lamports,
    refusal: comma ? { code: "not_an_amount", message: comma } : refusal,
  };
}

/**
 * What the deposit box shows, in this order, so that what it says never
 * contradicts the sale's state:
 * - `launched`: the launch has happened (the token's own state says live,
 *   and Bench's list doesn't have it yet): nothing moves, and the
 *   depositors' tokens are being paid out. For everyone.
 * - `closed`: the owner closed the sale and the launch is on its way:
 *   nothing moves. For everyone, with the viewer's own deposit where it is
 *   known.
 * - `visitor`: nobody is signed in.
 * - `loading`: the signed-in viewer's own lists of people haven't come yet:
 *   until they have, the page can't tell a connection from a stranger.
 * - `owner`, `invited`, `stranger`: as `SaleViewer` says.
 * - For a connection: `no_wallet` (theirs is still being created),
 *   `reading` (their own side of the sale hasn't been read, or the last
 *   read failed), `unconfirmed` (the chain doesn't keep this sale's mint
 *   under the token's number: nothing is offered), `stale` (the sale's
 *   figures are older than they may be to act on), and `form`.
 */
export type DepositBox =
  | { kind: "launched" }
  | { kind: "closed"; deposit: bigint | null }
  | { kind: "visitor" }
  | { kind: "loading" }
  | { kind: "owner" }
  | { kind: "invited" }
  | { kind: "stranger"; ownerKnown: boolean }
  | { kind: "no_wallet" }
  | { kind: "reading" }
  | { kind: "unconfirmed" }
  | { kind: "stale" }
  | { kind: "form"; lapsed: boolean };

export function depositBoxOf(input: {
  phase: SalePhaseName;
  launched: boolean;
  viewer: SaleViewer;
  /** Whether the signed-in viewer's own lists of people have come; true for nobody signed in. */
  peopleLoaded: boolean;
  /** Whether the viewer has a wallet. */
  hasWallet: boolean;
  /** The viewer's own side of the sale as last read; null until it is. */
  position: { deposit: bigint; mintConfirmed: boolean } | null;
  /** The last read of it failed. */
  positionFailed: boolean;
  /** The sale's figures are too old to act on. */
  stale: boolean;
}): DepositBox {
  const { phase, viewer, position } = input;
  if (input.launched) return { kind: "launched" };
  if (phase === "closed")
    return {
      kind: "closed",
      deposit:
        viewer.kind === "connection" && position && !input.positionFailed
          ? position.deposit
          : null,
    };
  if (viewer.kind === "visitor") return { kind: "visitor" };
  if (!input.peopleLoaded) return { kind: "loading" };
  if (viewer.kind === "owner") return { kind: "owner" };
  if (viewer.kind === "invited") return { kind: "invited" };
  if (viewer.kind === "stranger")
    return { kind: "stranger", ownerKnown: viewer.ownerKnown };
  if (!input.hasWallet) return { kind: "no_wallet" };
  if (!position || input.positionFailed) return { kind: "reading" };
  if (!position.mintConfirmed) return { kind: "unconfirmed" };
  if (input.stale) return { kind: "stale" };
  return { kind: "form", lapsed: phase === "lapsed" };
}

/** How old a sale's figures may be for a deposit to be offered on them. */
export const SALE_FIGURES_ACT_ON_SECONDS = 60;

/**
 * Whether figures read at `readAt` are too old to act on at `nowSeconds`
 * (both Unix seconds). Bench serves the last figures it could read for up
 * to a minute while the chain can't be read, and a page keeps its last
 * answer while Bench can't be asked: a deposit waits once they are older
 * than a minute.
 */
export function figuresTooOld(input: {
  readAt: number;
  nowSeconds: number;
}): boolean {
  return input.nowSeconds - input.readAt > SALE_FIGURES_ACT_ON_SECONDS;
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
