import type { KnownPerson } from "../identity/types";
import type { MarketAmount, MarketToken } from "../market/types";
import type { People } from "./join";

/**
 * A token's connections as its page draws them (decided 2026-11-14): every
 * one of the owner's connections by its TT number, which is public (the
 * market's `GET /api/market/tokens/<number>/connections`), with what that
 * token's owner is trusted with, from the market's own list. A name, and
 * since 2026-12-02 a picture, only where the viewer may see that person
 * (`people`); none is ever sent with a number. Pure, so the page only
 * draws it.
 */
export type ConnectionCircle = {
  /** The connection's token number: the n in "TT n". */
  number: number;
  /** One of the viewer's own connections. */
  mutual: boolean;
  /** Who it is, where the viewer may see them; null otherwise. */
  person: KnownPerson | null;
  /** What that token's owner is trusted with, where the token is live; null for one that isn't. */
  trustedWith: MarketAmount | null;
};

const lamportsOf = (amount: MarketAmount | null): bigint | null =>
  amount !== null && /^[0-9]+$/.test(amount.lamports)
    ? BigInt(amount.lamports)
    : null;

/**
 * The circles in the order the page draws them: the viewer themselves
 * first, where they are one of the owner's connections (2026-12-02, as on
 * the Trade page: "I should see myself as a conenction of another
 * person"), then the viewer's own connections, then by what each one's
 * owner is trusted with, the most first; tokens that aren't live after
 * those that are; the lower number first where two are equal.
 */
export function connectionCircles(input: {
  /** The owner's connections' token numbers, as the market answers them. */
  numbers: readonly number[];
  /** The numbers of the viewer's own connections among them. */
  mutual: readonly number[];
  people: People;
  /** The market's live tokens: what each is trusted with. */
  tokens: readonly MarketToken[];
}): ConnectionCircle[] {
  const mutual = new Set(input.mutual);
  const live = new Map(input.tokens.map((token) => [token.number, token]));
  const circles = [...new Set(input.numbers)].map((number) => ({
    number,
    mutual: mutual.has(number),
    person: input.people.get(number) ?? null,
    trustedWith: live.get(number)?.trustedWith ?? null,
  }));
  const isSelf = (circle: ConnectionCircle) =>
    circle.person?.relation === "self";
  return circles.sort((a, b) => {
    if (isSelf(a) !== isSelf(b)) return isSelf(a) ? -1 : 1;
    if (a.mutual !== b.mutual) return a.mutual ? -1 : 1;
    const [trustA, trustB] = [
      lamportsOf(a.trustedWith),
      lamportsOf(b.trustedWith),
    ];
    if (trustA !== null && trustB !== null && trustA !== trustB)
      return trustA > trustB ? -1 : 1;
    if ((trustA === null) !== (trustB === null))
      return trustA === null ? 1 : -1;
    return a.number - b.number;
  });
}
