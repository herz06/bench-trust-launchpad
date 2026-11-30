/**
 * The decisions of a trusted sale's page, as plain functions (the page
 * itself is in app/components/site/): who is looking, as far as depositing
 * goes, why a deposit, a level change or a take-back can't be made, said
 * before anything is asked of Bench, how a member's own trust level is
 * written, and what a number without a token is. Bench's server decides
 * all of it again before it approves a deposit
 * (app/lib/server/trusted-sale-access.ts). No server-only code.
 */
import type { KnownPerson } from "../identity/types";
import {
  formatSol,
  formatSolPrecise,
  lamportsLabel,
  lamportsMostTypeable,
  lamportsRounded,
} from "../money";
import {
  commaInAmount,
  typedLamports,
  type AmountUnit,
} from "../trade/amounts";
import {
  TYPED_LEVEL_MAX_LENGTH,
  type DepositOrder,
  type TypedLevel,
} from "./client";
import type { OwnLevel, OwnLevelState } from "./own-level";
import { MIN_LEVEL_LAMPORTS, NO_LIMIT } from "./seal";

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
 * - `stranger`: anyone else, also someone the owner has invited (an invite
 *   says nothing of the sender's token, decided 2026-11-27). `ownerKnown` says whether the page may show
 *   who the owner is (they are public), so that it can point to them.
 */
export type SaleViewer =
  | { kind: "visitor" }
  | { kind: "owner" }
  | { kind: "connection" }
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

/** Where the member's token account of the token stands (ticket.ts: OwnPosition). */
export type TokenAccountState =
  { open: true } | { open: false; lamports: bigint };

/**
 * What a deposit pays besides its amount to open the member's token account
 * of the token (the second review's H-11: the deposit opens it, paid by the
 * member's wallet, so the payout pays the tokens into it): nothing where it
 * is open, else what the cluster asks a token account to hold (`rent`, read
 * from the cluster at runtime: 1,488,440 lamports today), less the lamports
 * already at its address. It stays in the account, and comes back when the
 * account is closed.
 */
export function tokenAccountRentDue(
  tokenAccount: TokenAccountState,
  rent: bigint
): bigint {
  if (tokenAccount.open) return 0n;
  return rent > tokenAccount.lamports ? rent - tokenAccount.lamports : 0n;
}

/**
 * What the deposit box says where a deposit opens the member's token
 * account (`tokenAccountRentDue` above 0): plainly, that it does, what that
 * takes from the wallet, and that it comes back. Null where nothing needs
 * saying. In dollars where Bench has a rate, with the SOL beside them to
 * the millionth, as the amount is small.
 */
export function tokenAccountNote(
  rentDue: bigint,
  solUsd: number | null
): string | null {
  if (rentDue <= 0n) return null;
  const sol = formatSolPrecise(rentDue);
  const amount =
    solUsd === null ? sol : `${lamportsLabel(rentDue, solUsd)} (${sol})`;
  return `This deposit also opens your token account for this token, which will hold your tokens. That takes ${amount} from your wallet, and you get it back if you close the account.`;
}

/**
 * Why a deposit of `lamports` can't be made; null if it can.
 *
 * Bench pays the transaction's fee and the ticket's rent, so the wallet
 * needs the amount and, where the deposit opens the member's token account
 * (`tokenAccountRent`, 0 where it is open), that account's rent. What stays
 * in it must be nothing or at least the wallet's own rent minimum: the
 * network refuses a wallet left with less. So where everything less than
 * all that can go would leave too little, only all of it can go: the whole
 * wallet, less the token account's rent.
 */
export function depositRefusal(input: {
  phase: SalePhaseName;
  /** Whether anything was typed, and the lamports it stands for; null if it is no amount. */
  typed: boolean;
  lamports: bigint | null;
  walletLamports: bigint;
  /** What the cluster asks a wallet to hold. */
  walletMinimum: bigint;
  /** What this deposit pays to open the member's token account (`tokenAccountRentDue`); none by default. */
  tokenAccountRent?: bigint;
  words: AmountWords;
}): DepositRefusal | null {
  const { phase, typed, lamports, walletLamports, walletMinimum, words } =
    input;
  const rent = input.tokenAccountRent ?? 0n;
  if (phase === "closed")
    return {
      code: "sale_closed",
      message:
        "The owner has closed this Trusted Sale. The token is launching, and nothing can be deposited now.",
    };
  if (!typed) return { code: "no_amount", message: "Enter an amount." };
  if (lamports === null)
    return { code: "not_an_amount", message: "That isn't an amount." };
  if (lamports < MIN_DEPOSIT_LAMPORTS)
    return {
      code: "below_minimum",
      message: `A deposit is at least ${words.atLeast(MIN_DEPOSIT_LAMPORTS)}.`,
    };
  const held = heldIn(words);
  if (lamports + rent > walletLamports)
    return {
      code: "more_than_wallet",
      message:
        rent > 0n
          ? `Not enough SOL. You have ${held(walletLamports)} in your wallet, and opening your token account takes ${words.atLeast(rent)} as well.`
          : `Not enough SOL. You have ${held(walletLamports)} in your wallet.`,
    };
  const left = walletLamports - rent - lamports;
  if (left > 0n && left < walletMinimum) {
    const most = walletLamports - rent - walletMinimum;
    const leaves = held(left);
    const why = `That would leave ${leaves} in your wallet, less than the ${words.atLeast(walletMinimum)} the network asks a wallet to hold.`;
    // "Up to" names the largest amount that can be typed, and only where
    // that is a deposit: in whole cents, typed back, it can fall below the
    // minimum even where the most itself is above it. With a token account
    // to open, "all of it" is the wallet less its rent: what Max puts in.
    if (most < MIN_DEPOSIT_LAMPORTS)
      return {
        code: "leaves_too_little",
        message:
          rent > 0n
            ? `${why} Only all that is left once your token account is open can go: press Max.`
            : `${why} Only all of it can go: press Max.`,
      };
    const typeable = words.mostTypeable(most);
    return {
      code: "leaves_too_little",
      message:
        typeable.lamports >= MIN_DEPOSIT_LAMPORTS
          ? rent > 0n
            ? `${why} Deposit up to ${typeable.text}, or press Max.`
            : `${why} Deposit up to ${typeable.text}, or everything.`
          : `${why} No amount in whole cents fits: press Max to deposit all of it.`,
    };
  }
  return null;
}

/**
 * How a refusal writes what a wallet holds or keeps. Something is never
 * written as nothing: an amount the words write as they write 0 (in
 * dollars, below a cent) is "less than" the least amount they write.
 */
const heldIn = (words: AmountWords) => (amount: bigint) =>
  amount > 0n && words.atMost(amount) === words.atMost(0n)
    ? `less than ${words.atLeast(1n)}`
    : words.atMost(amount);

/**
 * Why a level change (a deposit of 0 SOL) can't open the member's token
 * account where it opens it (`rent` above 0): the wallet can't pay its
 * rent, or would keep less than its own rent minimum. Null where it can,
 * and where nothing is opened.
 */
function openingRefusal(
  opening: { rent: bigint; walletLamports: bigint; walletMinimum: bigint },
  words: AmountWords
): DepositRefusal | null {
  const { rent, walletLamports, walletMinimum } = opening;
  if (rent <= 0n) return null;
  const held = heldIn(words);
  if (rent > walletLamports)
    return {
      code: "more_than_wallet",
      message: `Not enough SOL. Changing your level also opens your token account, which takes ${words.atLeast(rent)}, and you have ${held(walletLamports)} in your wallet.`,
    };
  const left = walletLamports - rent;
  if (left > 0n && left < walletMinimum)
    return {
      code: "leaves_too_little",
      message: `Opening your token account would leave ${held(left)} in your wallet, less than the ${words.atLeast(walletMinimum)} the network asks a wallet to hold.`,
    };
  return null;
}

/**
 * The most a deposit can put in: the whole wallet, less what it pays to
 * open the member's token account (`tokenAccountRentDue`). What Max stands
 * for; 0 where that leaves nothing.
 */
export function depositMost(
  walletLamports: bigint,
  tokenAccountRent: bigint
): bigint {
  return walletLamports > tokenAccountRent
    ? walletLamports - tokenAccountRent
    : 0n;
}

/**
 * What the deposit box works out from its form: the lamports a deposit
 * would move, and why it can't be made (`depositRefusal`); null where it
 * can. Amounts are typed in dollars where Bench has a rate and in SOL
 * where it hasn't, as in the trade box (app/lib/trade/amounts.ts). `all`
 * stands for all that can go, to the lamport (`depositMost`: the whole
 * wallet, less the rent of the token account the deposit opens): typed, it
 * couldn't be hit.
 */
export function depositPlan(input: {
  phase: SalePhaseName;
  form: { text: string; unit: AmountUnit; all: boolean };
  /** Dollars per SOL; null without a rate. */
  solUsd: number | null;
  walletLamports: bigint;
  walletMinimum: bigint;
  /** What the deposit pays to open the member's token account (`tokenAccountRentDue`): 0 where it is open. */
  tokenAccountRent: bigint;
  words: AmountWords;
}): { lamports: bigint | null; refusal: DepositRefusal | null } {
  const { phase, form, solUsd, walletLamports, walletMinimum, words } = input;
  const lamports = form.all
    ? depositMost(walletLamports, input.tokenAccountRent)
    : typedLamports(form.text, form.unit, solUsd);
  const refusal = depositRefusal({
    phase,
    typed: form.all || form.text.trim() !== "",
    lamports,
    walletLamports,
    walletMinimum,
    tokenAccountRent: input.tokenAccountRent,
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
 * - `owner`, `stranger`: as `SaleViewer` says.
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
  "Your SOL is used to buy at launch. You can withdraw it until the owner closes the Trusted Sale. Your order buys from the sale's start until it is full or the sale reaches your trust level, and what it doesn't buy comes back to you after the launch. The creator can withdraw all SOL in the pool right after launch, which drops the price to near zero. You keep your tokens.";

/** A participant's share of what is committed, as a list writes it: one decimal, "<0.1%" for less. */
export function shareLabel(lamports: bigint, total: bigint): string {
  if (total <= 0n || lamports <= 0n) return "0%";
  const tenths = (lamports * 1000n) / total;
  if (tenths === 0n) return "<0.1%";
  if (tenths >= 1000n) return "100%";
  return `${tenths / 10n}.${tenths % 10n}%`;
}

// ---------------------------------------------------------------- the trust level (step 15)

/**
 * What the level part of the deposit box holds: no limit (where a new
 * order starts), or a level as typed, in the unit it was typed in. Like the
 * amount, what was typed counts only in that unit (the box clears it when
 * the unit changes).
 */
export type LevelForm =
  { kind: "none" } | { kind: "typed"; text: string; unit: AmountUnit };

export type LevelRefusalCode =
  "no_level" | "not_a_level" | "level_below_minimum" | "level_too_high";

export type LevelRefusal = { code: LevelRefusalCode; message: string };

/**
 * What the level part works out from its form, with the box's unit rule
 * (as `depositPlan`: dollars at the page's rate, SOL without one): the level
 * in lamports, fixed at this rate now, what was typed for it, and why it
 * can't be one. Bench seals no limit, or at least 0.001 SOL.
 */
export function levelPlan(input: {
  form: LevelForm;
  solUsd: number | null;
  words: AmountWords;
}): {
  level: bigint | null;
  typed: TypedLevel | null;
  refusal: LevelRefusal | null;
} {
  const { form, solUsd, words } = input;
  if (form.kind === "none")
    return { level: NO_LIMIT, typed: null, refusal: null };
  const refused = (code: LevelRefusalCode, message: string) => ({
    level: null,
    typed: null,
    refusal: { code, message },
  });
  const text = form.text.trim();
  if (text === "")
    return refused("no_level", "Enter a trust level, or choose No limit.");
  const level = typedLamports(text, form.unit, solUsd);
  if (level === null)
    return refused(
      "not_a_level",
      commaInAmount(text, form.unit) ?? "That isn't an amount."
    );
  if (level < MIN_LEVEL_LAMPORTS)
    return refused(
      "level_below_minimum",
      `A trust level is at least ${words.atLeast(MIN_LEVEL_LAMPORTS)}.`
    );
  if (level >= NO_LIMIT)
    return refused(
      "level_too_high",
      "That is more than any sale can hold: choose No limit."
    );
  if (text.length > TYPED_LEVEL_MAX_LENGTH)
    return refused("not_a_level", "Type the trust level with fewer decimals.");
  return { level, typed: { text, unit: form.unit }, refusal: null };
}

/** Typed digits with thousands separators: "5000.5" as "5,000.5". */
function grouped(text: string): string {
  const [whole, fraction] = text.split(".");
  const digits = BigInt(whole || "0").toLocaleString("en-US");
  return fraction === undefined || fraction === ""
    ? digits
    : `${digits}.${fraction}`;
}

/** Typed dollars as money: "$5,000", "$5,000.50", "$0.15". */
function typedDollars(text: string): string {
  const [whole, fraction] = text.split(".");
  const digits = BigInt(whole || "0").toLocaleString("en-US");
  return fraction === undefined || fraction === ""
    ? `$${digits}`
    : `$${digits}.${fraction.padEnd(2, "0").slice(0, 2)}`;
}

/**
 * A level as the member sets it: as typed ("$5,000", "32.1 SOL"), the SOL
 * it is fixed at where nothing typed came back, "No limit" for none. No SOL
 * beside dollars: setting a level doesn't show it (the user, 2026-11-30, UI
 * round 10); the member's view of their own order does (`levelLabel`).
 */
export function typedLevelLabel(level: OwnLevel): string {
  if (level.level === NO_LIMIT) return "No limit";
  if (level.typed?.unit === "usd") return typedDollars(level.typed.text);
  if (level.typed?.unit === "sol") return `${grouped(level.typed.text)} SOL`;
  return formatSol(level.level);
}

/**
 * A member's own level as their view writes it: as typed, with the SOL it
 * is fixed at beside dollars ("$5,000 (32.1 SOL)"); in SOL as typed ("32.1
 * SOL"); the SOL alone where nothing typed came back; "No limit" for none
 * (docs/creator-withdrawal-model.md, Presale and launch 1: the member sees
 * their own level as typed, with the SOL it is fixed at).
 */
export function levelLabel(level: OwnLevel): string {
  const typed = typedLevelLabel(level);
  return level.level !== NO_LIMIT && level.typed?.unit === "usd"
    ? `${typed} (${formatSol(level.level)})`
    : typed;
}

/** A level in a sentence: "no limit", or "a trust level of $5,000 (32.1 SOL)". */
export function levelPhrase(level: OwnLevel): string {
  return level.level === NO_LIMIT
    ? "no limit"
    : `a trust level of ${levelLabel(level)}`;
}

/**
 * What the deposit box's button does:
 * - `deposit`: SOL into the order, with the level the order then has:
 *   a new order's (`new`), the one it keeps (`kept`: `order.keeps` is then
 *   the ticket's seal where it has one, as the same level seals the same),
 *   or a new one for it (`changed`).
 * - `level`: a level change: 0 SOL, the order sealed anew with its new
 *   level.
 */
export type OrderAction =
  | {
      kind: "deposit";
      lamports: bigint;
      order: DepositOrder;
      level: "new" | "kept" | "changed";
    }
  | { kind: "level"; order: DepositOrder };

export type OrderRefusalCode =
  | DepositRefusalCode
  | LevelRefusalCode
  | "level_reading"
  | "level_unreadable"
  | "level_missing"
  | "same_level";

/**
 * What the box does with its form, and why not where it can't:
 * - **A new order** (nothing deposited) carries the level of the level part
 *   (No limit to start with).
 * - **An order that holds SOL** keeps its level, as its member's own view
 *   has it, while the level part isn't being edited (`form` null): adding
 *   SOL then keeps the same level and the same seal. Until that level is
 *   read, deposits wait. With the level part edited, the order gets the
 *   level typed there, converted now; with no amount typed, that alone is a
 *   level change of 0 SOL.
 * - `refusal` is the first reason it can't, in this order: the amount's
 *   (depositPlan), then the level's. "Nothing typed" (`no_amount`) is said
 *   on the press, not before.
 * - A level change goes through the deposit too, so where it opens the
 *   member's token account (`opening.rent` above 0) the wallet must pay that
 *   account's rent and keep its own minimum (`openingRefusal`).
 * - `note`: a level below the order itself, which then can't buy whole.
 */
export function orderPlan(input: {
  /** The amount part, as `depositPlan` works it out. */
  amount: { lamports: bigint | null; refusal: DepositRefusal | null };
  /** What the member's order holds now, and its seal. */
  deposit: bigint;
  seal: Uint8Array | null;
  /** Where their own level stands (own-level.ts). */
  own: OwnLevelState;
  /** The level part, where it is being edited; null where the order keeps its level. A new order's is never null: it starts at No limit. */
  form: LevelForm | null;
  solUsd: number | null;
  words: AmountWords;
  /** What the deposit pays to open the member's token account (`tokenAccountRentDue`), and the wallet that pays it; nothing by default. */
  opening?: { rent: bigint; walletLamports: bigint; walletMinimum: bigint };
}): {
  action: OrderAction | null;
  refusal: { code: OrderRefusalCode; message: string } | null;
  note: string | null;
} {
  const { amount, deposit, seal, own, solUsd, words } = input;
  const hasOrder = deposit > 0n;
  const form = input.form ?? (hasOrder ? null : { kind: "none" as const });

  // The level the order would have, and why there is none.
  let level: DepositOrder | null = null;
  let levelRefusal: { code: OrderRefusalCode; message: string } | null = null;
  if (form) {
    const plan = levelPlan({ form, solUsd, words });
    if (plan.level !== null) level = { level: plan.level, typed: plan.typed };
    levelRefusal = plan.refusal;
  } else if (own.kind === "known") {
    level = {
      level: own.level.level,
      typed: own.level.typed,
      ...(own.sealed && seal ? { keeps: seal } : {}),
    };
  } else if (own.kind === "reading") {
    levelRefusal = {
      code: "level_reading",
      message: "Your trust level is being read.",
    };
  } else if (own.kind === "failed") {
    levelRefusal = {
      code: "level_unreadable",
      message:
        "Your trust level can't be read right now, so adding to your order waits until it can. Trying again.",
    };
  } else {
    levelRefusal = {
      code: "level_missing",
      message:
        "Bench can't find your trust level. Set it again with Change level to add to your order.",
    };
  }

  const refused = (refusal: { code: OrderRefusalCode; message: string }) => ({
    action: null,
    refusal,
    note: null,
  });
  /** A level below the whole order: then not all of it can buy. */
  const noteFor = (order: DepositOrder, total: bigint) =>
    order.level < total
      ? `Your trust level is below your order: at most ${words.atMost(order.level)} of it can buy, as your order stops once the sale reaches your level.`
      : null;
  // Nothing typed for the amount: with the level edited, a level change.
  if (amount.refusal?.code === "no_amount") {
    if (!hasOrder || !form) return refused(amount.refusal);
    if (levelRefusal || !level) return refused(levelRefusal ?? amount.refusal);
    if (own.kind === "known" && own.level.level === level.level)
      return refused({
        code: "same_level",
        message: "That is your trust level already.",
      });
    const short = input.opening ? openingRefusal(input.opening, words) : null;
    if (short) return refused(short);
    return {
      action: { kind: "level", order: level },
      refusal: null,
      note: noteFor(level, deposit),
    };
  }
  if (amount.refusal || amount.lamports === null)
    return refused(
      amount.refusal ?? {
        code: "not_an_amount",
        message: "That isn't an amount.",
      }
    );
  if (levelRefusal || !level)
    return refused(
      levelRefusal ?? { code: "no_level", message: "Enter a trust level." }
    );
  return {
    action: {
      kind: "deposit",
      lamports: amount.lamports,
      order: level,
      level: !hasOrder ? "new" : form ? "changed" : "kept",
    },
    refusal: null,
    note: noteFor(level, deposit + amount.lamports),
  };
}

/**
 * What the box says its button will do, with `moved` writing an amount of
 * SOL as the box does: "You deposit $50.00 (0.698 SOL) with a max trust
 * level of $20,000.", or "… without a limit.", whether the order's level is
 * new, kept or changed (the user's words, 2026-11-30, UI round 10). The
 * level as the member set it, with no SOL beside its dollars
 * (`typedLevelLabel`). `opens`: the deposit opens the member's token
 * account too (`tokenAccountNote` says what that takes), so a level change
 * moves SOL into that account, if none into the sale.
 */
export function orderSentence(
  action: OrderAction,
  moved: (lamports: bigint) => string,
  opens = false
): string {
  const { order } = action;
  const limited = order.level !== NO_LIMIT;
  if (action.kind === "level") {
    const gets = limited
      ? `Your order gets a max trust level of ${typedLevelLabel(order)}.`
      : "Your order gets no limit.";
    return opens
      ? `${gets} No SOL goes into the sale.`
      : `${gets} No SOL moves.`;
  }
  const deposits = `You deposit ${moved(action.lamports)}`;
  return limited
    ? `${deposits} with a max trust level of ${typedLevelLabel(order)}.`
    : `${deposits} without a limit.`;
}
