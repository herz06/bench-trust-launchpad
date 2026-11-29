import "server-only";
import { sessionEpochs, sessions } from "@bench-network/db";
import { eq, sql } from "drizzle-orm";
import type { Database } from "./db";

/**
 * Each member's session epoch (migration 0019: `session_epochs`; the
 * verification round's N-24), which every session row's MAC covers
 * (session.ts). Split out of session.ts so that what ends a member's
 * sessions loads without Next: barring a member is a script run by node
 * (member-bar.ts, `npm run bar-member`).
 */

/** Reads or writes through the database, or a transaction on it. */
type Writer = Pick<Database, "select" | "insert" | "update" | "delete">;

/** The member's session epoch: 0 until their sessions were first ended. */
export async function sessionEpochOf(
  database: Pick<Database, "select">,
  userId: string
): Promise<number> {
  const [row] = await database
    .select({ epoch: sessionEpochs.epoch })
    .from(sessionEpochs)
    .where(eq(sessionEpochs.userId, userId))
    .limit(1);
  return row?.epoch ?? 0;
}

/** Adds one to the member's session epoch, answering the new one: every session row MAC'd before opens nothing from now on. */
export async function nextSessionEpoch(
  database: Writer,
  userId: string
): Promise<number> {
  const [row] = await database
    .insert(sessionEpochs)
    .values({ userId, epoch: 1 })
    .onConflictDoUpdate({
      target: sessionEpochs.userId,
      set: { epoch: sql`${sessionEpochs.epoch} + 1` },
    })
    .returning({ epoch: sessionEpochs.epoch });
  return row.epoch;
}

/**
 * Ends every Bench session of the member's, for good: their rows go, and
 * their epoch moves on, so none of them put back opens again (N-24). Run
 * it in the transaction that decides it. Answers how many rows went.
 */
export async function endMemberSessions(
  database: Writer,
  userId: string
): Promise<number> {
  await nextSessionEpoch(database, userId);
  const ended = await database
    .delete(sessions)
    .where(eq(sessions.userId, userId))
    .returning({ id: sessions.id });
  return ended.length;
}
