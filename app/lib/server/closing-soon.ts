import "server-only";
import { closingSoon, connections, users } from "@bench-network/db";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { CLOSING_SOON_SECONDS } from "../closing-soon/types";
import { db, type Database } from "./db";
import { MEMBER_ID, readMembers } from "./member-sql";

/**
 * An owner's "closing soon" signal in Bench's database (migration 0017;
 * docs/creator-withdrawal-model.md, Closing the trusted sale, rule 7): one
 * row per owner, with when they last told their connections that they mean
 * to close their trusted sale soon.
 *
 * - **A signal is active for 3 days from its press,** counted in the app as
 *   72 hours (`CLOSING_SOON_SECONDS`), never as calendar days: nothing has
 *   to reset it.
 * - **A press is one statement:** it adds the owner's row, or moves its time
 *   to the press only where the time it holds is 3 days old or more. Two
 *   presses at once, on any servers, start one signal: the second finds the
 *   first's row and is refused. The app's role can't remove a row, so a
 *   signal can't be taken back early.
 * - **The close ends it** without anything written here: a token that is
 *   live never shows the circle (app/lib/closing-soon/screen.ts), and My
 *   Token offers the press only while the sale is open.
 * - **Who is mailed:** the owner's connections whose address is confirmed
 *   (`email` with `email_verified_at`), as for an invitation (invites.ts),
 *   never an address that waits to be confirmed. Whose signal it is never
 *   goes into the mail (mailer.ts: closingSoonMail).
 *
 * A failed statement throws without the member's id or an address in its
 * error (member-sql.ts: readMembers).
 */

const WINDOW_MS = CLOSING_SOON_SECONDS * 1000;

/** The moment a signal that started before or at it has ended by `now`. */
const endedBefore = (now: Date) => new Date(now.getTime() - WINDOW_MS);

/** When a signal that started at `activatedAt` ends. */
export const signalEnd = (activatedAt: Date) =>
  new Date(activatedAt.getTime() + WINDOW_MS);

/**
 * A signal's end as the pages are told it: in Unix seconds, rounded up, so
 * that a page counts it as over only once a press would be taken again.
 */
export const endSeconds = (end: Date) => Math.ceil(end.getTime() / 1000);

/** What a press came to. */
export type Press =
  /** It started a signal, which shows until `until`. */
  | { activated: true; until: Date }
  /** A signal of the owner's is active already, until `until`: nothing changed. */
  | { activated: false; until: Date };

/**
 * `memberId` presses at `now`: their signal starts now, unless one of
 * theirs is still active (see above). Rejects for an id that names no
 * member, and where the database can't be read.
 */
export async function pressClosingSoon(
  memberId: string,
  now: Date,
  database: Database = db
): Promise<Press> {
  if (!MEMBER_ID.test(memberId)) throw new Error("closing-soon: not a member");
  const [started] = await readMembers("closing-soon", () =>
    database
      .insert(closingSoon)
      .values({ userId: memberId, activatedAt: now })
      .onConflictDoUpdate({
        target: closingSoon.userId,
        set: { activatedAt: sql`excluded.activated_at` },
        // Only a signal that has ended moves: one that is active stays as it is.
        setWhere: lte(closingSoon.activatedAt, endedBefore(now)),
      })
      .returning({ activatedAt: closingSoon.activatedAt })
  );
  if (started)
    return { activated: true, until: signalEnd(started.activatedAt) };
  // Refused: the owner's row is there and active. It can't have gone, and
  // only a press 3 days on moves it.
  const [active] = await readMembers("closing-soon", () =>
    database
      .select({ activatedAt: closingSoon.activatedAt })
      .from(closingSoon)
      .where(eq(closingSoon.userId, memberId))
      .limit(1)
  );
  if (!active) throw new Error("closing-soon: the signal could not be read");
  return { activated: false, until: signalEnd(active.activatedAt) };
}

/**
 * Until when `memberId`'s signal shows, if one is active at `now`; null
 * otherwise, and for an id that names no member.
 */
export async function closingSoonUntil(
  memberId: string,
  now: Date,
  database: Database = db
): Promise<Date | null> {
  if (!MEMBER_ID.test(memberId)) return null;
  const [row] = await readMembers("closing-soon", () =>
    database
      .select({ activatedAt: closingSoon.activatedAt })
      .from(closingSoon)
      .where(
        and(
          eq(closingSoon.userId, memberId),
          gt(closingSoon.activatedAt, endedBefore(now))
        )
      )
      .limit(1)
  );
  return row ? signalEnd(row.activatedAt) : null;
}

/**
 * Where the mails of `memberId`'s press go: the confirmed address of each
 * of their connections, whoever invited whom. One statement, a scan per
 * side of the pair as in connections.ts, then each connection's row by its
 * key. Nothing for an id that names no member.
 */
export async function closingSoonRecipients(
  memberId: string,
  database: Database = db
): Promise<string[]> {
  if (!MEMBER_ID.test(memberId)) return [];
  const member = memberId.toLowerCase();
  const rows = await readMembers("closing-soon", () =>
    database.execute(sql`
      select connection.email
      from (
        select pair.user_b_id as id
        from ${connections} pair
        where pair.user_a_id = ${member}::uuid
        union all
        select pair.user_a_id as id
        from ${connections} pair
        where pair.user_b_id = ${member}::uuid
      ) side
      join ${users} connection on connection.id = side.id
      where connection.email is not null
        and connection.email_verified_at is not null`)
  );
  const addresses: string[] = [];
  for (const { email } of rows)
    if (typeof email === "string" && email.length > 0) addresses.push(email);
  return addresses;
}
