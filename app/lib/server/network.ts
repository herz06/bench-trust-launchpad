import "server-only";
import { connectionRequests, users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { isTrialTokenNumber } from "../trial-tokens";
import { db, type Database } from "./db";
import { serverEnv } from "./env";

/**
 * Whether an X account is a founder's: listed in FOUNDER_X_USER_IDS, by X
 * account id, never by handle, which can change owners
 * (docs/connections-and-approvals.md §1). Founders start the network, and
 * they alone see the Map until it opens to everyone (docs/docs-index.md,
 * step 49).
 */
export function isFounder(xUserId: string): boolean {
  return serverEnv.FOUNDER_X_USER_IDS.includes(xUserId);
}

/**
 * Network members (docs/connections-and-approvals.md §1): founders, listed by
 * X account id, everyone who has received at least one invitation, in any
 * state (the first one unlocks the network for good), and Bench's own test
 * accounts for the trial launch, which no member has to invite: the members
 * whose token number is a trial number (../trial-tokens.ts). That number
 * never changes, so such an account stays in the network whatever
 * TRIAL_X_USER_IDS says later. Only network members
 * have a token, so only they need pull keys (§7.3), and only for them does
 * Bench pay pull-key transactions.
 */
export async function isNetworkMember(
  member: { xUserId: string },
  database: Database = db
): Promise<boolean> {
  if (isFounder(member.xUserId)) return true;
  const [invitation] = await database
    .select({ id: connectionRequests.id })
    .from(connectionRequests)
    .where(eq(connectionRequests.toXUserId, member.xUserId))
    .limit(1);
  if (invitation) return true;
  // Asked last: only who has no invitation costs this second read.
  const [own] = await database
    .select({ tokenNumber: users.tokenNumber })
    .from(users)
    .where(eq(users.xUserId, member.xUserId))
    .limit(1);
  return Boolean(own && isTrialTokenNumber(own.tokenNumber));
}
