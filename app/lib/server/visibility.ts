import "server-only";
import { connectionRequests, connections, users } from "@bench-network/db";
import { sql } from "drizzle-orm";
import type { KnownPerson, Relation } from "../identity/types";
import { db, type Database } from "./db";
import { idList, MEMBER_ID, memberIds, readMembers } from "./member-sql";

/**
 * Who may see whose token (docs/connections-and-approvals.md, section 1;
 * docs/README__Bench.md, Trade). A token's number is public: every live
 * token is listed as `TT <n>`. The person behind it is not. This module is
 * the one place that decides who may see whom, and the only code that reads
 * another member's identity columns to show them.
 *
 * A viewer sees who is behind a member's token only if one of these holds.
 * The first that holds is the relation reported:
 *
 * 1. `self`: the member is the viewer.
 * 2. `connection`: a `connections` row exists for the two.
 * 3. `invited_you`: the member sent the viewer an invite, a
 *    `connection_requests` row from the member to the viewer's X account id,
 *    in any state but `withdrawn`. The direction matters: being invited by
 *    someone shows their token; inviting someone shows nothing of theirs.
 *    The X account id counts, never the handle, which can change owners.
 * 4. `published`: the member has published their profile
 *    (`users.profile_published_at`), which is permanent.
 * 5. `pulled`: the member has pulled their token's liquidity at least once,
 *    which makes their profile public for good (decided 2026-11-11). That is
 *    on the chain, not in the database: the caller reads it there and passes
 *    the members it holds for (`Pulled`). It is never stored.
 *
 * A signed-out visitor gets only 4 and 5. Everyone else is invisible:
 * nothing that says who they are is read, and an answer never says whether
 * they exist. A member who can't be seen, an id that names nobody and an id
 * that is no id at all come out the same: absent.
 *
 * What comes back for display is a `KnownPerson` and nothing else of a
 * member: no wallet, ciphertext or lookup hash, no email, no X account id
 * and no internal id. The maps are keyed by internal ids, for the caller to
 * join its own rows with. Those keys must never be serialised: not into a
 * response, a page, a log or an error.
 *
 * Nothing is logged here, and no error of the database's is passed on (see
 * `read`, and member-sql.ts, which this module shares with connections.ts:
 * what makes an id a member's, a list of them as one parameter, and a
 * failed statement's error without its parameters).
 */

/** The signed-in member who looks, as their session names them; null for a signed-out visitor. */
export type Viewer = { id: string; xUserId: string } | null;

/** Member ids whose token has been pulled at least once (from the chain, given by the caller). */
export type Pulled = ReadonlySet<string>;

/**
 * The most people `knownPeople` or `publicPeople` hands out, lowest token
 * numbers first: far above today's scale, and a ceiling on what one answer
 * can carry. A list of exactly this length may have been cut.
 */
export const PEOPLE_LIMIT = 5_000;

/**
 * The states in which an invite shows its sender to the person invited:
 * every state but `withdrawn`. Named one by one, so that a state added later
 * shows nothing until it is added here.
 */
const SHOWING_INVITE = sql.raw("('pending', 'ignored', 'accepted')");

const RELATIONS: ReadonlySet<string> = new Set<Relation>([
  "self",
  "connection",
  "invited_you",
  "published",
  "pulled",
]);

const isRelation = (value: unknown): value is Relation =>
  typeof value === "string" && RELATIONS.has(value);

/** The relations that are the viewer's own, as opposed to the profiles everyone may see. */
const OWN_RELATIONS: ReadonlySet<Relation> = new Set<Relation>([
  "self",
  "connection",
  "invited_you",
]);

/** The viewer if they can name a member; null for a signed-out visitor and for anything else. */
function memberViewer(viewer: Viewer): NonNullable<Viewer> | null {
  if (!viewer) return null;
  if (typeof viewer.id !== "string" || !MEMBER_ID.test(viewer.id)) return null;
  if (typeof viewer.xUserId !== "string" || viewer.xUserId === "") return null;
  return { id: viewer.id.toLowerCase(), xUserId: viewer.xUserId };
}

/**
 * Runs one statement. If it fails, the database's error is not passed on:
 * drizzle writes a failed statement's parameters into its message, and here
 * those are members' ids and the viewer's X account id, which would travel
 * with the error into whatever catches or logs it. Only Postgres' or the
 * driver's short error code is kept (member-sql.ts).
 */
const read = <Rows>(statement: () => PromiseLike<Rows>): Promise<Rows> =>
  readMembers("visibility", statement);

/**
 * Which of the candidates the viewer may see, and why: the one decision.
 *
 * One statement over `users where id = any(candidates)` works out each
 * candidate's relation by the rules above, in their order, and returns only
 * the ids that have one. It selects no column that says who a member is.
 *
 * - The candidates and the pulled set are members' ids. Anything in them
 *   that isn't a uuid is left out before the statement, without an error: an
 *   error would say which ids were well-formed.
 * - No candidate, no statement.
 * - The viewer's own rules (1 to 3) hang on the viewer's row, found by their
 *   id and their X account id together. A viewer whose two don't belong to
 *   one member is nobody, and sees what a signed-out visitor sees. For a
 *   signed-out visitor those rules aren't in the statement at all.
 * - Of the pulled set, the statement is given only the candidates in it.
 *
 * The keys are internal ids (lowercase, in the candidates' order), for the
 * caller's own joining: never serialise them.
 */
export async function visibleMembers(
  viewer: Viewer,
  candidateIds: readonly string[],
  pulled: Pulled,
  database: Database = db
): Promise<Map<string, Relation>> {
  const visible = new Map<string, Relation>();
  const candidates = memberIds(candidateIds);
  if (candidates.length === 0) return visible;
  const pulledIds = new Set(memberIds(pulled));
  const pulledCandidates = candidates.filter((id) => pulledIds.has(id));
  const who = memberViewer(viewer);

  const own = who
    ? {
        rules: sql`
          when member.id = viewer.id then 'self'
          when exists (
            select 1 from ${connections} pair
            where (pair.user_a_id = viewer.id and pair.user_b_id = member.id)
               or (pair.user_a_id = member.id and pair.user_b_id = viewer.id)
          ) then 'connection'
          when exists (
            select 1 from ${connectionRequests} invite
            where invite.from_user_id = member.id
              and invite.to_x_user_id = viewer.x_user_id
              and invite.status in ${SHOWING_INVITE}
          ) then 'invited_you'`,
        viewer: sql`
          left join ${users} viewer
            on viewer.id = ${who.id}::uuid and viewer.x_user_id = ${who.xUserId}`,
      }
    : { rules: sql``, viewer: sql`` };

  const rows = await read(() =>
    database.execute(sql`
      select decided.id, decided.relation
      from (
        select
          member.id,
          case${own.rules}
            when member.profile_published_at is not null then 'published'
            when member.id = any(${idList(pulledCandidates)}) then 'pulled'
          end as relation
        from ${users} member${own.viewer}
        where member.id = any(${idList(candidates)})
      ) decided
      where decided.relation is not null`)
  );

  const decided = new Map<string, Relation>();
  for (const { id, relation } of rows) {
    if (typeof id === "string" && isRelation(relation))
      decided.set(id, relation);
  }
  for (const id of candidates) {
    const relation = decided.get(id);
    if (relation) visible.set(id, relation);
  }
  return visible;
}

/**
 * The people behind the candidates' tokens, for those the viewer may see:
 * each with the reason. `visibleMembers` decides first; who a member is gets
 * read only for the ids that passed, so nothing of anyone else leaves the
 * database. A card holds exactly the fields of `KnownPerson`.
 *
 * Between the decision and the reading nothing can be taken back: a
 * connection and an invite are never removed, an invite never becomes
 * withdrawn, and a profile stays published (migrations 0006 and 0011). Who
 * passed a moment ago still passes.
 *
 * The keys are internal ids, for the caller's own joining (a token's row
 * with its owner's card, say): never serialise them. Send the cards.
 */
export async function identityCards(
  viewer: Viewer,
  candidateIds: readonly string[],
  pulled: Pulled,
  database: Database = db
): Promise<Map<string, KnownPerson>> {
  const cards = new Map<string, KnownPerson>();
  const visible = await visibleMembers(viewer, candidateIds, pulled, database);
  if (visible.size === 0) return cards;

  const rows = await read(() =>
    database
      .select({
        id: users.id,
        tokenNumber: users.tokenNumber,
        xHandle: users.xHandle,
        benchHandle: users.benchHandle,
        name: users.name,
        xName: users.xName,
        xAvatarUrl: users.xAvatarUrl,
      })
      .from(users)
      .where(sql`${users.id} = any(${idList([...visible.keys()])})`)
  );
  const found = new Map(rows.map((row) => [row.id, row]));
  for (const [id, relation] of visible) {
    const row = found.get(id);
    if (!row) continue;
    cards.set(id, {
      tokenNumber: row.tokenNumber,
      xHandle: row.xHandle,
      benchHandle: row.benchHandle,
      name: row.name || row.xName || null,
      avatarUrl: row.xAvatarUrl,
      relation,
    });
  }
  return cards;
}

const byTokenNumber = (a: KnownPerson, b: KnownPerson) =>
  a.tokenNumber - b.tokenNumber;

/**
 * Everyone the viewer may know besides the public profiles: themselves,
 * their connections, the members who invited them. For the viewer's own
 * browser, by token number.
 *
 * Bounded by the viewer's own rows: one per connection, one per invite sent
 * to them, and themselves. That grows with the member, not with Bench, and
 * `PEOPLE_LIMIT` caps it: the viewer, then the lowest token numbers.
 *
 * The first statement only gathers whom to ask about, by the viewer's rows.
 * `identityCards` then decides each of them like any other candidate, so
 * nobody is listed here whom `visibleMembers` wouldn't show.
 */
export async function knownPeople(
  viewer: NonNullable<Viewer>,
  pulled: Pulled,
  database: Database = db
): Promise<KnownPerson[]> {
  const who = memberViewer(viewer);
  if (!who) return [];
  const rows = await read(() =>
    database.execute(sql`
      select member.id
      from ${users} member
      where member.id in (
        select ${who.id}::uuid
        union all
        select pair.user_b_id from ${connections} pair
        where pair.user_a_id = ${who.id}::uuid
        union all
        select pair.user_a_id from ${connections} pair
        where pair.user_b_id = ${who.id}::uuid
        union all
        select invite.from_user_id from ${connectionRequests} invite
        where invite.to_x_user_id = ${who.xUserId}
          and invite.status in ${SHOWING_INVITE}
      )
      order by (member.id = ${who.id}::uuid) desc, member.token_number
      limit ${PEOPLE_LIMIT}`)
  );
  const cards = await identityCards(who, gathered(rows), pulled, database);
  return [...cards.values()]
    .filter((person) => OWN_RELATIONS.has(person.relation))
    .sort(byTokenNumber);
}

/**
 * The profiles everyone may see: published, or pulled. The same for every
 * viewer, signed in or not, by token number.
 *
 * Bounded by the members who have published their profile or pulled their
 * token. That grows with Bench, so `PEOPLE_LIMIT` caps it, lowest token
 * numbers first.
 *
 * The first statement only gathers whom to ask about. `identityCards` then
 * decides each of them as a signed-out visitor's candidate.
 */
export async function publicPeople(
  pulled: Pulled,
  database: Database = db
): Promise<KnownPerson[]> {
  const rows = await read(() =>
    database.execute(sql`
      select member.id
      from ${users} member
      where member.profile_published_at is not null
         or member.id = any(${idList(memberIds(pulled))})
      order by member.token_number
      limit ${PEOPLE_LIMIT}`)
  );
  const cards = await identityCards(null, gathered(rows), pulled, database);
  return [...cards.values()].sort(byTokenNumber);
}

/** The ids a gathering statement returned. */
function gathered(rows: Iterable<Record<string, unknown>>): string[] {
  const ids: string[] = [];
  for (const { id } of rows) if (typeof id === "string") ids.push(id);
  return ids;
}
