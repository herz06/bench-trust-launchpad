import "server-only";
import { connectionRequests } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { db, type Database } from "./db";
import { serverEnv } from "./env";

/**
 * Network members (docs/connections-and-approvals.md §1): founders, listed by
 * X account id, and everyone who has received at least one invitation, in
 * any state; the first one unlocks the network for good. Only network members
 * have a token, so only they need pull keys (§7.3), and only for them does
 * Bench pay pull-key transactions.
 */
export async function isNetworkMember(
  member: { xUserId: string },
  database: Database = db
): Promise<boolean> {
  if (serverEnv.FOUNDER_X_USER_IDS.includes(member.xUserId)) return true;
  const [invitation] = await database
    .select({ id: connectionRequests.id })
    .from(connectionRequests)
    .where(eq(connectionRequests.toXUserId, member.xUserId))
    .limit(1);
  return Boolean(invitation);
}
