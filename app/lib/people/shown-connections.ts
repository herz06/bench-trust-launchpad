/**
 * How many of an owner's connections a page draws: the Trade page's row
 * (the viewer's own and public profiles by their picture, the others as
 * the question mark of a person who isn't shown) and the first ones
 * on a token's page (by TT number since 2026-11-14:
 * app/lib/people/token-connections.ts).
 */
export const CONNECTIONS_SHOWN = 5;

/**
 * How many plain images follow the `named` connections that are drawn: up
 * to `CONNECTIONS_SHOWN` images in all, and never more than the owner has
 * connections.
 */
export function shownDots(count: number, named: number): number {
  return Math.max(0, Math.min(CONNECTIONS_SHOWN, count) - named);
}
