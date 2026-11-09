import "server-only";
import { connections } from "@bench-network/db";
import { and, eq } from "drizzle-orm";
import { db, type Database } from "./db";

/**
 * Connections as the trusted sale reads them (docs/connections-and-approvals.md
 * §1 and §5): a connection is one row per pair, smaller user id first
 * (`connections_ordered_pair`), permanent once written.
 */

/** users.id is a uuid; anything else names no member (and must not reach Postgres as one). */
const MEMBER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
