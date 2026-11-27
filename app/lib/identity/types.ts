/**
 * Who is behind a token, in the form a browser may be given
 * (docs/connections-and-approvals.md, section 1; docs/README__Bench.md,
 * Trade). A token's number is public; the person behind it is not. Only the
 * server decides who may see whom (app/lib/server/visibility.ts), and what
 * it hands out is one of these.
 *
 * Deliberately nothing else of a member: no internal id, no X account id,
 * no email and no wallet. Types only, so the browser imports them. No
 * server-only code.
 */

/** The person behind a token, with the token's number. */
export type Identity = {
  /** The number of the member's token, shown as `TT <n>`. */
  tokenNumber: number;
  /** Their X handle, lowercase, without "@". */
  xHandle: string;
  /** Their Bench handle; null until they have chosen one. */
  benchHandle: string | null;
  /** Their display name on Bench, or their name on X when they have none; null without either. */
  name: string | null;
  /** Their picture on X; null without one. */
  avatarUrl: string | null;
};

/**
 * Why the viewer may see a person, the strongest reason first:
 *
 * - `self`: it is the viewer.
 * - `connection`: the two are connected.
 * - `published`: the person published their profile, for everyone.
 *
 * An invite gives none (decided 2026-11-27): it shows who sent it, and
 * nothing of their token, until the two are connected.
 * - `pulled`: the person has pulled their token's liquidity, which makes
 *   their profile public for good.
 */
export type Relation = "self" | "connection" | "published" | "pulled";

/** A person the viewer may see, and why. */
export type KnownPerson = Identity & { relation: Relation };
