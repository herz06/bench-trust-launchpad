import type { MarketAmount, MarketPrice } from "./market/types";
import { typedLamports } from "./trade/amounts";

/**
 * How the pages write money. Every figure of Bench's routes comes in dollars
 * and in SOL (app/lib/market/types.ts); a page shows the dollars, and the
 * SOL wherever there is no rate, labelled as SOL: nothing is ever shown as
 * dollars that isn't (docs/docs-index.md, step 8). Formatting only: nothing
 * here decides how much money moves.
 */

export function formatUsd(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (abs === 0) return "$0";
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e4) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  if (abs >= 100) return `${sign}$${Math.round(abs).toLocaleString("en-US")}`;
  return `${sign}$${abs.toFixed(2)}`;
}

/**
 * A change in percent as a page writes it, to one decimal: "+1.2%",
 * "−3.4%" (a real minus), "0.0%" where it rounds to none.
 */
export function formatPct(value: number): string {
  const tenths = Math.round(value * 10);
  if (tenths === 0) return "0.0%";
  return `${tenths > 0 ? "+" : "−"}${(Math.abs(tenths) / 10).toFixed(1)}%`;
}

/** A token's price in dollars: tiny at the bottom, so three significant digits there. */
export function formatUsdPrice(value: number): string {
  if (value === 0) return "$0";
  if (value >= 0.01) return `$${value.toFixed(4)}`;
  const digits = Math.min(12, 2 - Math.floor(Math.log10(value)));
  return `$${value.toFixed(digits)}`;
}

/** Lamports as SOL with up to three decimal places. */
export function formatSol(lamports: bigint): string {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  if (abs > 0n && abs < 1_000_000n) return "<0.001 SOL";
  const milli = abs / 1_000_000n;
  const fraction = (milli % 1_000n)
    .toString()
    .padStart(3, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${milli / 1_000n}${fraction ? `.${fraction}` : ""} SOL`;
}

/**
 * Lamports as SOL with up to six decimal places, cut off: what leaves or
 * reaches a wallet in a trade, to the millionth of a SOL.
 */
export function formatSolPrecise(lamports: bigint): string {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  const millionths = abs / 1_000n;
  if (abs > 0n && millionths === 0n) return "<0.000001 SOL";
  const fraction = (millionths % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${millionths / 1_000_000n}${fraction ? `.${fraction}` : ""} SOL`;
}

/** Lamports as SOL to the lamport: all nine decimal places, without trailing zeros. What a transaction moves, exactly. */
export function formatSolExact(lamports: bigint): string {
  const negative = lamports < 0n;
  const abs = negative ? -lamports : lamports;
  const fraction = (abs % 1_000_000_000n)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${abs / 1_000_000_000n}${fraction ? `.${fraction}` : ""} SOL`;
}

/**
 * Lamports as a sentence that names a least or a most amount writes them:
 * dollars at `solUsd` rounded to the cent upwards (`up`) or downwards
 * (`down`), so that typing what the sentence names keeps it true; SOL to
 * the lamport without a rate.
 */
export function lamportsRounded(
  lamports: bigint,
  solUsd: number | null,
  direction: "up" | "down"
): string {
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0)
    return formatSolExact(lamports);
  // In millionths of a dollar per SOL, rounded to the nearest, as typed amounts are turned into lamports (trade/amounts.ts).
  const rate = BigInt(Math.round(solUsd * 1_000_000));
  // Cents: lamports × rate / 10^9 SOL / 10^4 millionths of a cent.
  const scaled = lamports * rate;
  const per = 1_000_000_000n * 10_000n;
  const cents = direction === "up" ? (scaled + per - 1n) / per : scaled / per;
  return centsWritten(cents);
}

/**
 * Whole cents as a sentence writes them: "$1,679.20". Written from the
 * bigint, never through a float: a float holds every whole cent exactly
 * only up to about 35 trillion dollars, and past that a figure rounded one
 * way could be written as if rounded the other.
 */
function centsWritten(cents: bigint): string {
  const abs = cents < 0n ? -cents : cents;
  const fraction = (abs % 100n).toString().padStart(2, "0");
  return `$${cents < 0n ? "-" : ""}${(abs / 100n).toLocaleString("en-US")}.${fraction}`;
}

/** Whole cents as a member types them: digits and a point, no commas ("1679.20"). */
function centsTyped(cents: bigint): string {
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/**
 * The largest amount a member can type that stands for no more than
 * `lamports` once typed back, written the way `lamportsRounded` writes
 * amounts, and the lamports it stands for typed back (trade/amounts.ts:
 * typedLamports). For a sentence that names the most a
 * member may type ("Deposit up to …").
 *
 * In dollars a whole number of cents: the cents `lamports` rounds down to,
 * or one more where that still types back to no more than `lamports`.
 * Typed back, dollars are divided by the rate and rounded down again, so
 * the cent above the rounded-down one can still fit; two cents above never
 * do while a cent is worth a lamport or more (up to $10,000,000 a SOL).
 * Without a rate: SOL to the lamport, which types back exactly.
 */
export function lamportsMostTypeable(
  lamports: bigint,
  solUsd: number | null
): { text: string; lamports: bigint } {
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0)
    return { text: formatSolExact(lamports), lamports };
  const rate = BigInt(Math.round(solUsd * 1_000_000));
  // A rate below half a millionth of a dollar: typed dollars stand for nothing.
  if (rate <= 0n) return { text: centsWritten(0n), lamports: 0n };
  const per = 1_000_000_000n * 10_000n;
  const typedBack = (cents: bigint) =>
    typedLamports(centsTyped(cents), "usd", solUsd) ?? 0n;
  let cents = (lamports * rate) / per;
  if (typedBack(cents + 1n) <= lamports) cents += 1n;
  return { text: centsWritten(cents), lamports: typedBack(cents) };
}

/**
 * Lamports that a member's own browser worked out, as a page shows them:
 * dollars at `solUsd` (dollars per SOL), always with their cents, or SOL
 * to the millionth without a rate. These are amounts a member pays,
 * receives or is short of, so they aren't rounded to whole dollars: "needs
 * $500, and you have $500" says nothing. Less than half a cent is
 * "<$0.01", never "$0.00": it is something.
 */
export function lamportsLabel(lamports: bigint, solUsd: number | null): string {
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0)
    return formatSolPrecise(lamports);
  const dollars = (Number(lamports) / 1e9) * solUsd;
  if (dollars > 0 && dollars < 0.005) return "<$0.01";
  return `$${dollars.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * A balance as the header and the profile show it: dollars at `solUsd`, as
 * `lamportsLabel` writes them, or SOL to three decimal places where Bench
 * has no rate (decided 2026-11-14: a SOL balance shows at most three).
 */
export function balanceLabel(lamports: bigint, solUsd: number | null): string {
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0)
    return formatSol(lamports);
  return lamportsLabel(lamports, solUsd);
}

/** A price in SOL per token, as the routes give it, cut to three significant digits. */
export function formatSolPrice(sol: string): string {
  const value = Number(sol);
  if (!Number.isFinite(value) || value === 0) return "0 SOL";
  if (value >= 0.01) return `${value.toFixed(4)} SOL`;
  const digits = Math.min(15, 2 - Math.floor(Math.log10(value)));
  return `${value.toFixed(digits)} SOL`;
}

/** An amount as a page shows it: dollars where the answer has a rate, SOL otherwise. */
export function money(amount: MarketAmount): string {
  return amount.usd === null
    ? formatSol(BigInt(amount.lamports))
    : formatUsd(Number(amount.usd));
}

/** A token's price as a page shows it: dollars where the answer has a rate, SOL otherwise. */
export function priceLabel(price: MarketPrice): string {
  return price.usd === null
    ? formatSolPrice(price.sol)
    : formatUsdPrice(Number(price.usd));
}

/** How long ago a moment was, as a list says it: "3d ago", "12m ago", "just now". */
export function agoLabel(unixSeconds: number, nowSeconds: number): string {
  const span = ago(unixSeconds, nowSeconds);
  return span === "now" ? "just now" : `${span} ago`;
}

/** How long ago a moment was, in the largest unit that fits: "3d", "5h", "12m", "now". */
export function ago(unixSeconds: number, nowSeconds: number): string {
  const seconds = Math.max(0, nowSeconds - unixSeconds);
  if (seconds < 60) return "now";
  if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}
