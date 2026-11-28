import "server-only";
import { mailDayCounts } from "@bench-network/db";
import { and, eq, sql } from "drizzle-orm";
import { db, type Database } from "./db";
import type { MailKind } from "./mail-kinds";
import type { MailCounter } from "./mailer";

/**
 * Each kind of mail's daily cap, counted in Bench's database for every
 * server together (the verification round's N-06; the kinds and their
 * caps: mail-kinds.ts; the table: migration 0020, `mail_day_counts`).
 *
 * - **A mail is counted before it goes,** and only while its kind's cap for
 *   the day leaves room: a mail that then isn't sent still counts. So the
 *   counts never fall behind what went out, whatever Resend answers.
 * - **A day is a UTC day by the database's clock:** every server counts
 *   into the same row, whatever its own clock says.
 * - **Two counts at once can't both take the last room:** the day's row is
 *   locked while it is counted up.
 * - Nothing of a mail, its address or its member is stored: a day, a kind
 *   and a number.
 */

/** Today, UTC, by the database's clock: the same in every statement of one transaction. */
const TODAY = sql`(now() at time zone 'utc')::date`;

/** Counts against `caps`, in `database` (see above). */
export function createMailCaps(
  caps: Readonly<Record<MailKind, number>>,
  database: Database = db
): MailCounter {
  return {
    async take(kind, count) {
      const cap = caps[kind];
      if (count <= 0 || !(cap > 0)) return 0;
      return database.transaction(async (tx) => {
        const today = and(
          eq(mailDayCounts.day, TODAY),
          eq(mailDayCounts.kind, kind)
        );
        await tx
          .insert(mailDayCounts)
          .values({ day: TODAY, kind, sent: 0 })
          .onConflictDoNothing();
        const [row] = await tx
          .select({ sent: mailDayCounts.sent })
          .from(mailDayCounts)
          .where(today)
          .for("update");
        const room = Math.max(0, cap - (row?.sent ?? cap));
        const taken = Math.min(count, room);
        if (taken > 0)
          await tx
            .update(mailDayCounts)
            .set({ sent: sql`${mailDayCounts.sent} + ${taken}` })
            .where(today);
        return taken;
      });
    },
  };
}
