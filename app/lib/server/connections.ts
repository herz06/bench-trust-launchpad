import "server-only";
import { connections, users } from "@bench-network/db";
import { and, eq, sql } from "drizzle-orm";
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
 * (`connectionCounts`).
 */
export const CONNECTION_COUNTS_STEP_MINUTES = 10;

/**
 * How many people each of `memberIds` is connected with: a figure for every
 * id that can name a member, 0 for one without a connection (and for one
 * that names nobody: it says nothing about who exists). How many
 * connections a token's owner has is public; who they are is not
 * (docs/README__Bench.md, Trade).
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
  const mark = asOf
    ? sql`${asOf.toISOString()}::timestamptz`
    : sql.raw(
        `date_bin(interval '${CONNECTION_COUNTS_STEP_MINUTES} minutes', now(), timestamptz 'epoch')`
      );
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
  for (const row of rows) {
    const { owner_id: owner, token_number: number } = row;
    if (typeof owner !== "string" || typeof number !== "number") continue;
    const numbers = shared.get(owner);
    if (numbers) numbers.push(number);
    else shared.set(owner, [number]);
  }
  return shared;
}
