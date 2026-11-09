import "server-only";
import { connectionRequests, connections, users } from "@bench-network/db";
import { and, eq, or } from "drizzle-orm";
import type { Database } from "./db";
import { fakeXUserId, sealFakeTurnkeyWallet } from "./fake-turnkey.dev";

/**
 * The dev trigger's database part (scripts/dev-connect.ts): two fake-Turnkey
 * members, connected as the Connections page will connect them. Dev builds
 * with the fake Turnkey organization only, on a local database: connections
 * are permanent, so this must never touch one with real members.
 */

/** X handles: letters, digits and underscores, at most 15 characters. */
const HANDLE = /^[A-Za-z0-9_]{1,15}$/;

export type DevMember = { id: string; xUserId: string; created: boolean };

/** The member `fake_<handle>`, created with a fake-Turnkey wallet if missing. */
async function ensureFakeMember(
  handle: string,
  database: Database
): Promise<DevMember> {
  if (!HANDLE.test(handle)) throw new Error(`Not an X handle: ${handle}`);
  const lower = handle.toLowerCase();
  const xUserId = fakeXUserId(lower);
  const [existing] = await database
    .select({ id: users.id })
    .from(users)
    .where(eq(users.xUserId, xUserId))
    .limit(1);
  if (existing) return { id: existing.id, xUserId, created: false };
  const [row] = await database
    .insert(users)
    .values({
      xUserId,
      xHandle: lower,
      xName: handle,
      benchHandle: lower,
      name: handle,
      email: `${lower}@example.com`,
      emailVerifiedAt: new Date(),
      onboardedAt: new Date(),
      ...(await sealFakeTurnkeyWallet(xUserId)),
    })
    .returning({ id: users.id });
  return { id: row.id, xUserId, created: true };
}

/**
 * Connects the fake members `fake_<handleA>` and `fake_<handleB>`, creating
 * either if missing: A's pending invite to B (or B's to A) is accepted, or an
 * accepted invite from A is written, then the connection row. Nothing changes
 * if they're connected already.
 */
export async function connectDevMembers(
  handleA: string,
  handleB: string,
  database: Database
): Promise<{
  members: [DevMember, DevMember];
  connection: "created" | "existed";
}> {
  if (handleA.toLowerCase() === handleB.toLowerCase())
    throw new Error("A member can't connect with themselves");
  const a = await ensureFakeMember(handleA, database);
  const b = await ensureFakeMember(handleB, database);
  const [userAId, userBId] = a.id < b.id ? [a.id, b.id] : [b.id, a.id];

  const connection = await database.transaction(async (tx) => {
    const [existing] = await tx
      .select({ requestId: connections.requestId })
      .from(connections)
      .where(
        and(eq(connections.userAId, userAId), eq(connections.userBId, userBId))
      )
      .limit(1);
    if (existing) return "existed" as const;

    const [pending] = await tx
      .select({ id: connectionRequests.id })
      .from(connectionRequests)
      .where(
        and(
          eq(connectionRequests.status, "pending"),
          or(
            and(
              eq(connectionRequests.fromUserId, a.id),
              eq(connectionRequests.toXUserId, b.xUserId)
            ),
            and(
              eq(connectionRequests.fromUserId, b.id),
              eq(connectionRequests.toXUserId, a.xUserId)
            )
          )
        )
      )
      .limit(1);
    let requestId: string;
    if (pending) {
      await tx
        .update(connectionRequests)
        .set({ status: "accepted", respondedAt: new Date() })
        .where(eq(connectionRequests.id, pending.id));
      requestId = pending.id;
    } else {
      const [invite] = await tx
        .insert(connectionRequests)
        .values({
          fromUserId: a.id,
          toXUserId: b.xUserId,
          toXHandle: handleB.toLowerCase(),
          toXName: handleB,
          status: "accepted",
          respondedAt: new Date(),
        })
        .returning({ id: connectionRequests.id });
      requestId = invite.id;
    }
    await tx.insert(connections).values({ userAId, userBId, requestId });
    return "created" as const;
  });
  return { members: [a, b], connection };
}
