import { maxSellTokensOn, quoteSellOn, type TradePool } from "../amm/trade";

/**
 * What the trade box works out from what a member types, before any quote
 * (app/components/site/trade-box.tsx). Money is typed in dollars where
 * Bench has a dollar rate and in SOL where it hasn't: nothing is ever shown
 * as dollars that isn't (docs/docs-index.md, step 8), and a member can trade
 * without the rate. A sale is typed in the token it sells (`typedTokens`,
 * decided 2026-12-02). Pure, so the box only draws it.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** A Bench token has 6 decimals. */
export const BASE_UNITS_PER_TOKEN = 1_000_000n;

/** The unit a member types amounts in: dollars with a rate, SOL without. */
export type AmountUnit = "usd" | "sol";

/** What a typed amount may look like: digits, with at most one point. */
const TYPED = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

/**
 * What to say where typed text holds a comma (decided 2026-11-13, step 10):
 * an amount is typed with a dot and without commas. Bench writes thousands
 * with commas ("$1,679.20"), but for many members a comma is the decimal
 * point, so "1,500" could mean one and a half or fifteen hundred: it is
 * refused, with this reason, rather than read either way. Null where the text
 * has no comma.
 */
export function commaInAmount(text: string, unit: AmountUnit): string | null {
  if (!text.includes(",")) return null;
  return unit === "usd"
    ? "Type the amount without commas, with a dot before the cents, like 1679.20."
    : "Type the amount without commas, with a dot before the decimals, like 0.25.";
}

/**
 * A typed decimal as a whole number of `scale`ths, rounded down; null if it
 * isn't an amount. Worked out on the digits, never through a float.
 */
function parseScaled(text: string, scale: bigint): bigint | null {
  const typed = text.trim();
  if (!TYPED.test(typed)) return null;
  const [whole, fraction = ""] = typed.split(".");
  const digits = scale.toString().length - 1;
  const padded = fraction.slice(0, digits).padEnd(digits, "0");
  return BigInt(whole || "0") * scale + BigInt(padded || "0");
}

/**
 * A typed amount in lamports, rounded down; null if it isn't an amount, or
 * there is no rate to turn dollars into SOL with. In dollars it is divided
 * by the rate (dollars per SOL) in whole millionths of a dollar.
 */
export function typedLamports(
  text: string,
  unit: AmountUnit,
  solUsd: number | null
): bigint | null {
  if (unit === "sol") return parseScaled(text, LAMPORTS_PER_SOL);
  const micros = parseScaled(text, 1_000_000n);
  if (micros === null) return null;
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0) return null;
  // The rate in millionths of a dollar per SOL, rounded to the nearest.
  const rate = BigInt(Math.round(solUsd * 1_000_000));
  if (rate <= 0n) return null;
  return (micros * LAMPORTS_PER_SOL) / rate;
}

/**
 * Lamports as the text a member would type for them, in `unit`: dollars
 * with two decimals, SOL with up to four. For the Max button of a buy and
 * of a deposit, which fills the field with what it stands for. "" without
 * a rate.
 */
export function lamportsAsTyped(
  lamports: bigint,
  unit: AmountUnit,
  solUsd: number | null
): string {
  if (unit === "sol") {
    const tenThousandths = lamports / (LAMPORTS_PER_SOL / 10_000n);
    const fraction = (tenThousandths % 10_000n)
      .toString()
      .padStart(4, "0")
      .replace(/0+$/, "");
    return `${tenThousandths / 10_000n}${fraction ? `.${fraction}` : ""}`;
  }
  if (solUsd === null || !Number.isFinite(solUsd) || solUsd <= 0) return "";
  const rate = BigInt(Math.round(solUsd * 1_000_000));
  // In cents, rounded down.
  const cents = (lamports * rate) / LAMPORTS_PER_SOL / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/**
 * A typed number of tokens in base units, cut after the sixth decimal; null
 * if it isn't an amount. What a sale's field holds (the user, 2026-12-02:
 * "for all sells, the field should be in the token that is sold"): the
 * member types how many tokens to sell, never what the sale should bring.
 */
export function typedTokens(text: string): bigint | null {
  return parseScaled(text, BASE_UNITS_PER_TOKEN);
}

/**
 * Base units as the text a member would type for them: tokens with up to
 * six decimals and no thousands separators (a comma isn't an amount:
 * `commaInAmount`). Exact: typed again it is the same amount. For Max and
 * the shares of a sale, which fill the field with the tokens they stand for,
 * to one decimal since 2026-12-02 (`tokensToOneDecimal`).
 */
export function tokensAsTyped(baseUnits: bigint): string {
  const fraction = (baseUnits % BASE_UNITS_PER_TOKEN)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  return `${baseUnits / BASE_UNITS_PER_TOKEN}${fraction ? `.${fraction}` : ""}`;
}

/** A tenth of a token, in base units. */
const TENTH_OF_A_TOKEN = BASE_UNITS_PER_TOKEN / 10n;

/**
 * Tokens rounded down to one decimal: what a sale's field shows for a share
 * and for Max (the user, 2026-12-02: "when selling and selecting a % it
 * shows too many numbers behind the . just show one number behind the . ,
 * max should still sell all of it, also the smaller decimals that are not
 * shown in the field"). A share then sells what the field shows; Max sells
 * every token, the decimals not shown too (plan.ts: `sellAll`). An amount
 * under a tenth keeps its own digits, so the field never shows 0 for
 * tokens there are.
 */
export function tokensToOneDecimal(baseUnits: bigint): bigint {
  const tenths = baseUnits - (baseUnits % TENTH_OF_A_TOKEN);
  return tenths > 0n ? tenths : baseUnits;
}

/**
 * The fewest tokens whose sale brings at least `lamportsWanted`; at most
 * `holding`, and at most what the pool can pay for. Null if no such sale
 * exists: the holding is too small, or the pool can't pay that much.
 *
 * Until 2026-12-02 a sale was typed as what it should bring, and this found
 * its tokens. The box no longer asks it (a sale is typed in tokens:
 * `typedTokens`); the tests of where a sale goes privately still size their
 * sales with it.
 *
 * A larger sale never brings less, so the amount is found by halving. The
 * quote throws for a pool it doesn't know: so does this.
 */
export function tokensForProceeds(
  pool: TradePool,
  lamportsWanted: bigint,
  holding: bigint
): bigint | null {
  if (lamportsWanted <= 0n) return null;
  const most = maxSellTokensOn(pool);
  const cap = holding < most ? holding : most;
  if (cap <= 0n) return null;
  const brings = (tokens: bigint) => quoteSellOn(pool, tokens)?.amountOut ?? 0n;
  if (brings(cap) < lamportsWanted) return null;
  let low = 1n;
  let high = cap;
  while (low < high) {
    const middle = (low + high) / 2n;
    if (brings(middle) >= lamportsWanted) high = middle;
    else low = middle + 1n;
  }
  return low;
}

/** Base units as tokens for a page: whole tokens with thousands separators, and up to two decimals below a thousand. */
export function formatTokens(baseUnits: bigint): string {
  const whole = baseUnits / BASE_UNITS_PER_TOKEN;
  if (whole >= 1_000n) return whole.toLocaleString("en-US");
  const hundredths = (baseUnits * 100n) / BASE_UNITS_PER_TOKEN;
  if (hundredths === 0n) return baseUnits === 0n ? "0" : "<0.01";
  const fraction = (hundredths % 100n)
    .toString()
    .padStart(2, "0")
    .replace(/0+$/, "");
  return `${hundredths / 100n}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Tokens to the hundredth, cut, with thousands separators, as the trade
 * box's estimate writes them: "350,278.31" (decided 2026-11-14); "<0.01"
 * for less, "0" for none.
 */
export function formatTokensFine(baseUnits: bigint): string {
  const hundredths = (baseUnits * 100n) / BASE_UNITS_PER_TOKEN;
  if (hundredths <= 0n) return baseUnits === 0n ? "0" : "<0.01";
  const fraction = (hundredths % 100n)
    .toString()
    .padStart(2, "0")
    .replace(/0+$/, "");
  return `${(hundredths / 100n).toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

/** A fee over 10^9 as a percentage for a page: "1.5%", "0.36%". */
export function formatFee(numerator: bigint): string {
  // In ten-thousandths of a percent: 15,000,000 of 10^9 is 1.5%.
  const tenThousandths = numerator / 1_000n;
  const fraction = (tenThousandths % 10_000n)
    .toString()
    .padStart(4, "0")
    .replace(/0+$/, "");
  return `${tenThousandths / 10_000n}${fraction ? `.${fraction}` : ""}%`;
}
