import type { Position } from "../portfolio/positions";

/**
 * A connection's row on the Connections page says what the viewer holds of
 * the connection's token (decided 2026-11-14, after the user's design), in
 * lamports, by the connection's token number. Pure, so the page only draws
 * it. What the connection held of the viewer's token ("They hold") left the
 * row on 2026-11-30 (UI round 10), and with it what worked that out.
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
