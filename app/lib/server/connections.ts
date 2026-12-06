import "server-only";
import { connections, users } from "@bench-network/db";
import { and, eq, sql } from "drizzle-orm";
import { CONNECTIONS_SHOWN } from "../people/shown-connections";
import { db, type Database } from "./db";
import { idList, MEMBER_ID, memberIds, readMembers } from "./member-sql";

/**
 * Connections as the trusted sale and the pages read them
 * (docs/connections-and-approvals.md §1 and §5; docs/README__Bench.md,
 * Trade): a connection is one row per pair, smaller user id first
 * (`connections_ordered_pair`), permanent once written.
 */

/**
 * Whether two members are connected: a `connections` row exists for the pair.
 * A member is never connected to themselves, and a malformed id names no
 * member. Postgres orders uuids by their bytes, which is the order of their
 * lowercase text, so the pair is looked up as stored.
 */
export async function areConnected(
  memberA: string,
  memberB: string,
  database: Database = db
): Promise<boolean> {
  if (!MEMBER_ID.test(memberA) || !MEMBER_ID.test(memberB)) return false;
  const a = memberA.toLowerCase();
  const b = memberB.toLowerCase();
  if (a === b) return false;
  const [userAId, userBId] = a < b ? [a, b] : [b, a];
  const [row] = await database
    .select({ userAId: connections.userAId })
    .from(connections)
    .where(
      and(eq(connections.userAId, userAId), eq(connections.userBId, userBId))
    )
    .limit(1);
  return Boolean(row);
}

/**
 * The step in which the public counts of connections move, in minutes
 * (`connectionCounts`), and the public lists of their token numbers with
 * them (`connectionNumbers`).
 */
export const CONNECTION_COUNTS_STEP_MINUTES = 10;

/**
 * The instant the public figures count connections up to: the last
 * 10-minute mark of the database's clock, or `asOf` where a test puts it.
 * One expression for the counts and the lists, so the two can't come apart.
 * Postgres' `now()` is the statement's start, so every use in one statement
 * is the same mark.
 */
function markOf(asOf?: Date) {
  return asOf
    ? sql`${asOf.toISOString()}::timestamptz`
    : sql.raw(
        `date_bin(interval '${CONNECTION_COUNTS_STEP_MINUTES} minutes', now(), timestamptz 'epoch')`
      );
}

/**
 * How many people each of `memberIds` is connected with: a figure for every
 * id that can name a member, 0 for one without a connection (and for one
 * that names nobody: it says nothing about who exists). How many
 * connections a token's owner has is public (docs/README__Bench.md, Trade),
 * and since 2026-11-14 their token numbers too (`connectionNumbers`); their
 * names are not.
 *
 * **Counted up to the last 10-minute mark of the database's clock,** not up
 * to now. A public count that moved the moment a connection was made would
 * tell everyone when its owner connected, to the second. This way it moves
 * with the mark, and whoever asks, whenever, on whichever server, is given
 * the same figure until the next one. (Two counts that rise at the same
 * mark still tell that those two owners connected: docs/docs-index.md, step
 * 9, part 2, known limit.)
 *
 * `asOf` puts the mark somewhere else: for tests.
 *
 * Two index scans, one per side of the pair, however many members are asked
 * about.
 */
export async function connectionCounts(
  ids: readonly string[],
  database: Database = db,
  asOf?: Date
): Promise<Map<string, number>> {
  const members = memberIds(ids);
  const counts = new Map(members.map((id) => [id, 0]));
  if (members.length === 0) return counts;
  const mark = markOf(asOf);
  const rows = await readMembers("connections", () =>
    database.execute(sql`
      select side.id, sum(side.pairs)::int as pairs
      from (
        select pair.user_a_id as id, count(*) as pairs
        from ${connections} pair
        where pair.user_a_id = any(${idList(members)})
          and pair.created_at <= ${mark}
        group by pair.user_a_id
        union all
        select pair.user_b_id as id, count(*) as pairs
        from ${connections} pair
        where pair.user_b_id = any(${idList(members)})
          and pair.created_at <= ${mark}
        group by pair.user_b_id
      ) side
      group by side.id`)
  );
  for (const { id, pairs } of rows) {
    if (typeof id === "string" && typeof pairs === "number" && counts.has(id))
      counts.set(id, pairs);
  }
  return counts;
}

/**
 * The most token numbers `connectionNumbers` gives for one member: the
 * lowest. Far above what a page draws, and a ceiling on what one answer can
 * carry; its `total` still counts them all.
 */
export const CONNECTION_NUMBERS_LISTED = 2_000;

/**
 * The token numbers of the people `memberId` is connected with, the lowest
 * first and at most `CONNECTION_NUMBERS_LISTED` of them, with how many there
 * are in all. Who a live token's owner is connected with is public by token
 * number since 2026-11-14; names stay private. So the statement reads a
 * number and a count, and nothing else of anyone: no name, handle, wallet
 * or id comes out of it.
 *
 * **Counted up to the same mark as `connectionCounts`** (`markOf`), so
 * `total` is the member's public count whenever the two are read after the
 * same mark. A connection joins the list when it joins the count, at a
 * 10-minute mark of the database's clock: neither says to the minute when it
 * was made. Connections are never removed, so a list read at a later mark
 * holds every number of one read at an earlier mark. `asOf` puts the mark
 * somewhere else: for tests.
 *
 * One statement in the shape of `connectionCounts`: an index scan per side
 * of the pair, then each other member's row by its key for their number. A
 * member without a connection, and an id that names nobody, has none, with
 * a total of 0. An id that isn't one never reaches Postgres.
 */
export async function connectionNumbers(
  memberId: string,
  database: Database = db,
  asOf?: Date
): Promise<{ total: number; numbers: number[] }> {
  const [member] = memberIds([memberId]);
  if (member === undefined) return { total: 0, numbers: [] };
  const mark = markOf(asOf);
  const rows = await readMembers("connections", () =>
    database.execute(sql`
      select connection.token_number as number,
        (count(*) over ())::int as total
      from (
        select pair.user_b_id as id
        from ${connections} pair
        where pair.user_a_id = ${member}::uuid
          and pair.created_at <= ${mark}
        union all
        select pair.user_a_id as id
        from ${connections} pair
        where pair.user_b_id = ${member}::uuid
          and pair.created_at <= ${mark}
      ) side
      join ${users} connection on connection.id = side.id
      order by connection.token_number
      limit ${CONNECTION_NUMBERS_LISTED}`)
  );
  // The count is the window's, taken before the cut: the same on every row.
  let total = 0;
  const numbers: number[] = [];
  for (const { number, total: all } of rows) {
    if (typeof number !== "number" || typeof all !== "number")
      throw new Error("connections: the numbers could not be read");
    numbers.push(number);
    total = all;
  }
  return { total, numbers };
}

/**
 * The most pairs `connectionGraph` gives: the lowest numbers. Far above the
 * hundreds of members the map is drawn for at first, and a ceiling on what
 * one answer can carry.
 */
export const CONNECTION_GRAPH_LIMIT = 20_000;

/**
 * Every connection, as the two members' token numbers, for the map
 * (GET /api/me/map). The map shows every connection by token number, also
 * between two tokens still in their trusted sale (decided 2026-12-03,
 * docs/connections-and-approvals.md §1, item 2); names stay private. Until
 * it opens to everyone only founders see it (decided 2026-12-06). So the
 * statement reads two numbers per pair and nothing else of anyone: no
 * name, handle, wallet or id comes out of it.
 *
 * **Counted up to the same mark as `connectionCounts`** (`markOf`): a pair
 * joins the map when it joins its two members' counts, at a 10-minute mark
 * of the database's clock, and never says to the minute when it was made.
 * **Ordered by the numbers, never by time**: each pair smaller number
 * first, the pairs by their smaller number and then their larger, so the
 * order doesn't tell which connection came first either.
 *
 * `limit` pairs at the most (`CONNECTION_GRAPH_LIMIT` unless a test says
 * otherwise), the lowest; `complete` is false where there are more. `asOf`
 * puts the mark somewhere else: for tests.
 *
 * One scan of the pairs up to the mark, then both members' rows by their
 * key for their numbers.
 */
export async function connectionGraph(
  database: Database = db,
  asOf?: Date,
  limit: number = CONNECTION_GRAPH_LIMIT
): Promise<{ links: [number, number][]; complete: boolean }> {
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error("connections: not a limit");
  const mark = markOf(asOf);
  const rows = await readMembers("connections", () =>
    database.execute(sql`
      select least(one.token_number, other.token_number) as low,
        greatest(one.token_number, other.token_number) as high
      from ${connections} pair
      join ${users} one on one.id = pair.user_a_id
      join ${users} other on other.id = pair.user_b_id
      where pair.created_at <= ${mark}
      order by low, high
      limit ${limit + 1}`)
  );
  const links: [number, number][] = [];
  for (const { low, high } of rows) {
    if (typeof low !== "number" || typeof high !== "number")
      throw new Error("connections: the pairs could not be read");
    links.push([low, high]);
  }
  // One row past the ceiling says that there are more.
  const complete = links.length <= limit;
  return { links: links.slice(0, limit), complete };
}

/**
 * The most pairs of an owner and a connection `sharedConnections` hands
 * out, by owner: far above what a page draws, and a ceiling on what one
 * answer can carry.
 */
export const SHARED_CONNECTIONS_LIMIT = 20_000;

/**
 * For each of `ownerIds`: which of the viewer's own connections are
 * connected to that member, as those connections' token numbers, lowest
 * first. "I am connected to @peter. I see a live token TT 34 with 12
 * connections. I see @peter is one of these connections" (docs/README__Bench.md,
 * Trade). An owner none of the viewer's connections is connected to is
 * absent. Where the owner is the viewer, these are all of the viewer's
 * connections.
 *
 * Nothing of anyone else is in the answer: a token number is there only if
 * its member is connected to the viewer, who may see them anyway
 * (visibility.ts), and the viewer themselves is never one of them.
 *
 * The statement walks the viewer's connections' connections, so it grows
 * with the viewer's network, not with Bench.
 */
export async function sharedConnections(
  viewerId: string,
  ownerIds: readonly string[],
  database: Database = db
): Promise<Map<string, number[]>> {
  const shared = new Map<string, number[]>();
  const [viewer] = memberIds([viewerId]);
  const owners = memberIds(ownerIds);
  if (viewer === undefined || owners.length === 0) return shared;
  const rows = await readMembers("connections", () =>
    database.execute(sql`
      with mine as (
        select
          case when pair.user_a_id = ${viewer}::uuid
            then pair.user_b_id else pair.user_a_id end as id
        from ${connections} pair
        where pair.user_a_id = ${viewer}::uuid
           or pair.user_b_id = ${viewer}::uuid
      ),
      theirs as (
        select
          mine.id as connection_id,
          case when pair.user_a_id = mine.id
            then pair.user_b_id else pair.user_a_id end as owner_id
        from mine
        join ${connections} pair
          on pair.user_a_id = mine.id or pair.user_b_id = mine.id
      )
      select theirs.owner_id, connection.token_number
      from theirs
      join ${users} connection on connection.id = theirs.connection_id
      where theirs.owner_id = any(${idList(owners)})
      order by theirs.owner_id, connection.token_number
      limit ${SHARED_CONNECTIONS_LIMIT}`)
  );
  return byOwner(rows);
}

/** Rows of an owner's id and a token number, as a list of numbers by owner (in the rows' order). */
function byOwner(rows: readonly Record<string, unknown>[]) {
  const shared = new Map<string, number[]>();
  for (const row of rows) {
    const { owner_id: owner, token_number: number } = row;
    if (typeof owner !== "string" || typeof number !== "number") continue;
    const numbers = shared.get(owner);
    if (numbers) numbers.push(number);
    else shared.set(owner, [number]);
  }
  return shared;
}

/**
 * For each of `ownerIds`: which of the members in `publicIds` are connected
 * to that member, as their token numbers, lowest first. `publicIds` are the
 * members whose profile everyone may see (visibility.ts: publicPeople), and
 * the Trade page draws them by their picture on a token's row (2026-12-02,
 * the user: "public profiles (like scootlesai) should be visible there with
 * image"). An owner none of them is connected to is absent.
 *
 * Both halves are public already: who an owner is connected with, by token
 * number (`connectionNumbers`), and the person behind a public profile's
 * number. So it is **counted up to the same mark** as `connectionCounts`
 * and `connectionNumbers` (`markOf`): a public profile joins a token's row
 * when the connection joins its owner's count, which never says to the
 * minute when it was made. `asOf` puts the mark somewhere else: for tests.
 *
 * **The lowest `perOwner` of them for each owner** (`CONNECTIONS_SHOWN`
 * unless a test says otherwise): a row draws no more pictures than that,
 * and those are always enough, since the viewer's own connections, drawn
 * before them, can only take places that public profiles among them would
 * have taken. So one answer for every token stays as small as five numbers
 * a token, however many public profiles there are, and never meets the
 * ceiling.
 *
 * Two index scans, one per side of the pair, as `connectionCounts`, then
 * each public member's row by its key for their number.
 */
export async function publicConnections(
  publicIds: readonly string[],
  ownerIds: readonly string[],
  database: Database = db,
  asOf?: Date,
  perOwner: number = CONNECTIONS_SHOWN
): Promise<Map<string, number[]>> {
  const publics = memberIds(publicIds);
  const owners = memberIds(ownerIds);
  if (publics.length === 0 || owners.length === 0) return new Map();
  const mark = markOf(asOf);
  const rows = await readMembers("connections", () =>
    database.execute(sql`
      select ranked.owner_id, ranked.token_number
      from (
        select side.owner_id, person.token_number,
          row_number() over (
            partition by side.owner_id order by person.token_number
          ) as place
        from (
        select pair.user_a_id as public_id, pair.user_b_id as owner_id
        from ${connections} pair
        where pair.user_a_id = any(${idList(publics)})
          and pair.user_b_id = any(${idList(owners)})
          and pair.created_at <= ${mark}
        union all
        select pair.user_b_id as public_id, pair.user_a_id as owner_id
        from ${connections} pair
        where pair.user_b_id = any(${idList(publics)})
          and pair.user_a_id = any(${idList(owners)})
          and pair.created_at <= ${mark}
        ) side
        join ${users} person on person.id = side.public_id
      ) ranked
      where ranked.place <= ${perOwner}
      order by ranked.owner_id, ranked.token_number
      limit ${SHARED_CONNECTIONS_LIMIT}`)
  );
  return byOwner(rows);
}
