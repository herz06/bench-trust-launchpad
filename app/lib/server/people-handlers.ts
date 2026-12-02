import "server-only";
import type { KnownPerson, Relation } from "../identity/types";
import type { MyPeoplePayload, PublicPeoplePayload } from "../people/types";
import type { TokenOwners } from "./token-directory";

/**
 * GET /api/market/people and GET /api/me/people (the route files pass the
 * real dependencies; tests pass their own): who is behind a token, for
 * whoever may see it (docs/docs-index.md, step 9: a person is never sent
 * together with a wallet).
 *
 * The market routes name a token by its number and never a person. These
 * two say who is behind a number, and the browser puts the two together
 * (app/lib/people/join.ts):
 *
 * - **market/people** is public and the same for everyone: the profiles
 *   that are public, because their owner published them or has pulled the
 *   liquidity of their token. And `connected` (2026-12-02): for a live
 *   token, which of those profiles are connected to its owner, counted up
 *   to the public counts' 10-minute mark (connections.ts:
 *   publicConnections). Both halves of that are public already: who an
 *   owner is connected with, by token number, and who is behind a public
 *   profile's number. It reads no session and takes nothing from the
 *   request, and it may be cached by anyone.
 * - **me/people** is one member's own: themselves, their connections and
 *   the members who invited them, with `viewer`, the member's own token
 *   number, so a browser can drop an answer that is for someone else. And
 *   `mutual`: for a live token, which of the member's own connections are
 *   connected to its owner. Never cached, and never answered without a
 *   session.
 *
 * Who may see whom is decided in visibility.ts alone. What is checked here
 * on top:
 * - **A person is only named for a token number that is theirs on the
 *   chain.** Where a live token's owner isn't confirmed (token-directory.ts),
 *   whoever has that number in the database is left out of both answers.
 * - **A list holds only its own kind:** the public one only published and
 *   pulled profiles, the member's only their own people.
 * - **`mutual` names only people in the same answer:** a number is in it
 *   only if `people` holds that person as a connection of the member. So
 *   does `connected`: a number is in it only if `people` holds that public
 *   profile.
 * - Every person is written out field by field.
 *
 * Errors answer `{ error: { code, message } }`. Nothing about a request is
 * logged: only what shouldn't happen at all, as a fixed line.
 */

/**
 * How long a browser or a CDN may keep the public profiles, in seconds: as
 * long as the server itself keeps them before it reads them again
 * (market-runtime.ts).
 */
export const PUBLIC_PEOPLE_MAX_AGE_SECONDS = 15;

const PUBLIC = {
  "cache-control": `public, max-age=${PUBLIC_PEOPLE_MAX_AGE_SECONDS}, s-maxage=${PUBLIC_PEOPLE_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };
/** Every answer of a member's own route, whatever it says. */
const PRIVATE = { "cache-control": "private, no-store" };

type PeopleErrorCode = "signed_out" | "rate_limited" | "unavailable";

function errorResponse(
  status: number,
  code: PeopleErrorCode,
  message: string,
  headers: Record<string, string>
) {
  return Response.json({ error: { code, message } }, { status, headers });
}

const PUBLIC_RELATIONS: ReadonlySet<Relation> = new Set<Relation>([
  "published",
  "pulled",
]);
const OWN_RELATIONS: ReadonlySet<Relation> = new Set<Relation>([
  "self",
  "connection",
]);

/** A person as the routes send them: these six fields, and nothing else that came with them. */
function personOf(person: KnownPerson): KnownPerson {
  return {
    tokenNumber: person.tokenNumber,
    xHandle: person.xHandle,
    benchHandle: person.benchHandle,
    name: person.name,
    avatarUrl: person.avatarUrl,
    relation: person.relation,
  };
}

/** The people of `kinds` among `people` whose token number is theirs on the chain, by token number. */
function named(
  people: readonly KnownPerson[],
  kinds: ReadonlySet<Relation>,
  owners: TokenOwners
): KnownPerson[] {
  return people
    .filter(
      (person) =>
        kinds.has(person.relation) &&
        !owners.unconfirmed.has(person.tokenNumber)
    )
    .map(personOf)
    .sort((a, b) => a.tokenNumber - b.tokenNumber);
}

// ---------------------------------------------------------------- the public profiles

export type PublicProfilesDependencies = {
  /** The live tokens' owners; null while they can't be told (token-directory.ts). */
  owners(): Promise<TokenOwners | null>;
  /** The profiles everyone may see, given the members who have pulled (visibility.ts: publicPeople). */
  publicPeople(pulled: ReadonlySet<string>): Promise<KnownPerson[]>;
};

/**
 * The profiles everyone may see, as the public route lists them. Rejects
 * while the tokens' owners can't be told: without them nobody knows who has
 * pulled, and a list that lacks those profiles would pass for the whole.
 */
export async function readPublicPeople(
  deps: PublicProfilesDependencies
): Promise<KnownPerson[]> {
  const owners = await deps.owners();
  if (!owners) throw new Error("The tokens' owners can't be told");
  return named(
    await deps.publicPeople(owners.pulled),
    PUBLIC_RELATIONS,
    owners
  );
}

export type PublicConnectionsDependencies = {
  /** The live tokens' owners; null while they can't be told (token-directory.ts). */
  owners(): Promise<TokenOwners | null>;
  /**
   * By owner (a member's id): the token numbers of the members in
   * `publicIds` who are connected to that owner, up to the public counts'
   * mark (connections.ts: publicConnections).
   */
  publicConnections(
    publicIds: readonly string[],
    ownerIds: readonly string[]
  ): Promise<ReadonlyMap<string, readonly number[]>>;
};

/**
 * For each live token, by its number: the token numbers of `people` (the
 * public profiles as `readPublicPeople` lists them) who are connected to its
 * owner, lowest first; tokens without one are left out. The Trade page
 * draws them on the token's row by their picture (2026-12-02). Rejects
 * while the tokens' owners can't be told, as `readPublicPeople` does.
 */
export async function readPublicConnections(
  people: readonly KnownPerson[],
  deps: PublicConnectionsDependencies
): Promise<Record<string, number[]>> {
  const owners = await deps.owners();
  if (!owners) throw new Error("The tokens' owners can't be told");
  const listed = new Set(people.map((person) => person.tokenNumber));
  const publicIds = [...owners.members]
    .filter(([number]) => listed.has(number))
    .map(([, memberId]) => memberId);
  const shared = await deps.publicConnections(publicIds, [
    ...owners.members.values(),
  ]);
  const connected: Record<string, number[]> = {};
  for (const [number, memberId] of owners.members) {
    const numbers = [...new Set(shared.get(memberId) ?? [])]
      .filter((other) => other !== number && listed.has(other))
      .sort((a, b) => a - b);
    if (numbers.length > 0) connected[String(number)] = numbers;
  }
  return connected;
}

export type PublicPeopleDependencies = {
  /** The public profiles as the server keeps them (market-runtime.ts); null if it has none to serve. */
  people(): Promise<readonly KnownPerson[] | null>;
  /**
   * By live token number: which of those profiles are connected to its
   * owner, kept with them (readPublicConnections); null or absent: none.
   */
  connected?(): Promise<Readonly<Record<string, readonly number[]>> | null>;
};

/** GET /api/market/people (see above). */
export async function handlePublicPeople(
  deps: PublicPeopleDependencies
): Promise<Response> {
  try {
    const people = await deps.people();
    if (people) {
      const listed = people
        .filter((person) => PUBLIC_RELATIONS.has(person.relation))
        .map(personOf);
      // Only people in this same answer, whatever was kept with them; and
      // without these the profiles still go (they only add pictures).
      let kept: Readonly<Record<string, readonly number[]>> | null = null;
      try {
        kept = (await deps.connected?.()) ?? null;
      } catch {
        kept = null;
      }
      const numbers = new Set(listed.map((person) => person.tokenNumber));
      const connected: Record<string, number[]> = {};
      for (const [number, others] of Object.entries(kept ?? {})) {
        const shown = others.filter((other) => numbers.has(other));
        if (/^[1-9][0-9]*$/.test(number) && shown.length > 0)
          connected[number] = shown;
      }
      const body: PublicPeoplePayload = { people: listed, connected };
      return Response.json(body, { headers: PUBLIC });
    }
  } catch {
    console.error("[people] public failed");
  }
  return errorResponse(
    503,
    "unavailable",
    "Profiles aren't available right now",
    NOT_CACHED
  );
}

// ---------------------------------------------------------------- a member's own people

export type MyPeopleDependencies = {
  /** The signed-in member, from their session; null when nobody is signed in. */
  sessionUser(): Promise<{
    id: string;
    xUserId: string;
    tokenNumber: number;
  } | null>;
  /** Whether this member may ask again now (a rate limit per member). */
  allow(memberId: string): boolean;
  /** The live tokens' owners; null while they can't be told (token-directory.ts). */
  owners(): Promise<TokenOwners | null>;
  /** The member, their connections and the members who invited them (visibility.ts: knownPeople). */
  knownPeople(
    viewer: { id: string; xUserId: string },
    pulled: ReadonlySet<string>
  ): Promise<KnownPerson[]>;
  /**
   * By owner (a member's id): the token numbers of the viewer's connections
   * who are connected to that owner (connections.ts: sharedConnections).
   */
  sharedConnections(
    viewerId: string,
    ownerIds: readonly string[]
  ): Promise<ReadonlyMap<string, readonly number[]>>;
};

/** GET /api/me/people (see above). */
export async function handleMyPeople(
  deps: MyPeopleDependencies
): Promise<Response> {
  try {
    const user = await deps.sessionUser();
    if (!user)
      return errorResponse(401, "signed_out", "Not signed in", PRIVATE);
    if (!deps.allow(user.id))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again in a minute.",
        PRIVATE
      );
    const owners = await deps.owners();
    if (owners) {
      const [known, shared] = await Promise.all([
        deps.knownPeople({ id: user.id, xUserId: user.xUserId }, owners.pulled),
        deps.sharedConnections(user.id, [...owners.members.values()]),
      ]);
      const people = named(known, OWN_RELATIONS, owners);
      const connected = new Set(
        people
          .filter((person) => person.relation === "connection")
          .map((person) => person.tokenNumber)
      );
      const mutual: Record<string, number[]> = {};
      for (const [number, memberId] of owners.members) {
        const numbers = [...new Set(shared.get(memberId) ?? [])]
          .filter((connection) => connected.has(connection))
          .sort((a, b) => a - b);
        if (numbers.length > 0) mutual[String(number)] = numbers;
      }
      const body: MyPeoplePayload = {
        viewer: user.tokenNumber,
        people,
        mutual,
      };
      return Response.json(body, { headers: PRIVATE });
    }
  } catch {
    console.error("[people] mine failed");
  }
  return errorResponse(
    503,
    "unavailable",
    "Your connections aren't available right now",
    PRIVATE
  );
}
