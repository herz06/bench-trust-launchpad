import type { MarketParticipant, MarketToken } from "../market/types";
import type { MyHolder } from "../my-token/holders";
import { valueOf, type Position } from "../portfolio/positions";

/**
 * A connection's row on the Connections page says what the viewer holds of
 * the connection's token and what the connection holds of the viewer's
 * (decided 2026-11-14, after the user's design), in lamports, by the
 * connection's token number. Pure, so the page only draws it.
 */

/**
 * What the viewer holds, by token number: a live token's tokens at the
 * market's price, and a deposit in a trusted sale at what was deposited
 * (the viewer's own positions, read by their own browser). Null until the
 * positions are read.
 */
export function youHoldByNumber(
  positions: readonly Position[] | null
): ReadonlyMap<number, bigint> | null {
  if (!positions) return null;
  const held = new Map<number, bigint>();
  for (const position of positions) {
    const number =
      position.kind === "token" ? position.token.number : position.number;
    if (number === null) continue;
    const worth =
      position.kind === "token" ? position.value : position.lamports;
    held.set(number, (held.get(number) ?? 0n) + worth);
  }
  return held;
}

/**
 * What each holder of the viewer's own token holds of it, by their token
 * number: once the viewer's token is live, the tokens on the owner's list of
 * holders at the market's price; while its trusted sale runs, each
 * depositor's deposit. Holders Bench names only by wallet aren't anyone's
 * number and are left out. Null until what it needs is read.
 */
export function theyHoldByNumber(input: {
  /** The viewer's own token where it is live; null while it isn't (or isn't read). */
  myToken: MarketToken | null;
  /** The owner's list of holders, once the token is live; null while not read. */
  holders: readonly MyHolder[] | null;
  /** The sale's deposits while it runs; null while not read. */
  participants: readonly MarketParticipant[] | null;
}): ReadonlyMap<number, bigint> | null {
  const held = new Map<number, bigint>();
  if (input.myToken) {
    if (!input.holders) return null;
    for (const holder of input.holders) {
      if (!("tt" in holder.party)) continue;
      const value = valueOf(BigInt(holder.amount), input.myToken.price.sol);
      if (value === null) continue;
      const number = holder.party.tt;
      held.set(number, (held.get(number) ?? 0n) + value);
    }
    return held;
  }
  if (!input.participants) return null;
  for (const participant of input.participants) {
    if (!("tt" in participant.party)) continue;
    if (!/^[0-9]+$/.test(participant.amount.lamports)) continue;
    const number = participant.party.tt;
    held.set(
      number,
      (held.get(number) ?? 0n) + BigInt(participant.amount.lamports)
    );
  }
  return held;
}
