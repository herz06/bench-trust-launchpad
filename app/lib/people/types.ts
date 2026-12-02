import type { KnownPerson } from "../identity/types";

/**
 * What Bench's two people routes answer. Rows of the market routes name a
 * token by its number and never a person; these two lists say who is behind
 * a number, and the browser puts rows and names together (join.ts). So what
 * the chain shows anyone stays the same for everyone, and what only some may
 * see is asked for by them alone (docs/docs-index.md, step 9).
 */

/** `GET /api/market/people`: the profiles everyone may see, by token number. */
export type PublicPeoplePayload = {
  people: KnownPerson[];
  /**
   * For a live token, by its number: the token numbers of the public
   * profiles in `people` who are connected to that token's owner
   * (2026-12-02). Tokens without one are left out. Absent from an answer
   * made before it was added: none.
   */
  connected?: Record<string, number[]>;
};

/** `GET /api/me/people`: the people the signed-in member may see besides. */
export type MyPeoplePayload = {
  /** The member this answer is for, by their token number. A browser drops an answer for anyone else. */
  viewer: number;
  /** The member, their connections, and the members who invited them. */
  people: KnownPerson[];
  /**
   * For a live token, by its number: the token numbers of the member's own
   * connections who are connected to that token's owner. Tokens without one
   * are left out.
   */
  mutual: Record<string, number[]>;
};
