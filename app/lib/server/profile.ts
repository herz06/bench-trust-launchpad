import "server-only";
import { users } from "@bench-network/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, type Database } from "./db";
import { MEMBER_ID, readMembers } from "./member-sql";

/**
 * Publishing a member's profile (docs/connections-and-approvals.md, section
 * 1 and Storage; docs/README__Bench.md, Profile, "Publish Profile"): from
 * then on everyone sees who is behind their token, for good.
 *
 * `users.profile_published_at` holds when it happened, and is empty while
 * the profile is private. Migration 0011 put a trigger on it that refuses
 * every later change of a time once it is set, for every role, the
 * database owner included: so it is set once, and nothing here or anywhere
 * else can take it back or move it. Who may see a published profile is
 * decided in visibility.ts, which reads this column.
 *
 * Nothing is logged here, and no error of the database's is passed on
 * (member-sql.ts: drizzle writes a failed statement's parameters into its
 * message, and here that is the member's id).
 */

/**
 * Publishes `memberId`'s profile if it is still private, at the database's
 * own time, and answers when it was published: now, or the first time,
 * which stays. Null if no member has that id.
 *
 * Two statements, each its own snapshot: the update sets the time only
 * where it is still empty, and only where it didn't, the time already
 * there is read. A publish of the same member that commits between the two
 * is read by the second (its update waited for that one's row lock and
 * then found the time set), so two at once answer the same time.
 */
export async function publishProfile(
  memberId: string,
  database: Database = db
): Promise<Date | null> {
  // An id that names no member never reaches Postgres as one.
  if (typeof memberId !== "string" || !MEMBER_ID.test(memberId)) return null;
  const [published] = await readMembers("profile", () =>
    database
      .update(users)
      .set({ profilePublishedAt: sql`now()` })
      .where(and(eq(users.id, memberId), isNull(users.profilePublishedAt)))
      .returning({ at: users.profilePublishedAt })
  );
  if (published?.at) return published.at;
  const [row] = await readMembers("profile", () =>
    database
      .select({ at: users.profilePublishedAt })
      .from(users)
      .where(eq(users.id, memberId))
      .limit(1)
  );
  return row?.at ?? null;
}
