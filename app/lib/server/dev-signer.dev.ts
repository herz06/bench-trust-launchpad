import "server-only";
import { users } from "@bench-network/db";
import type { Address, ReadonlyUint8Array, SignatureBytes } from "@solana/kit";
import { eq } from "drizzle-orm";
import { db } from "./db";
import { devSign, devWalletAddress } from "./dev-wallets.dev";

/** Dev builds only: whether a member is a dev member (`dev_<handle>`, from scripts/dev-members.ts). */
export async function isDevMember(memberId: string): Promise<boolean> {
  const [row] = await db
    .select({ xUserId: users.xUserId })
    .from(users)
    .where(eq(users.id, memberId))
    .limit(1);
  return Boolean(row?.xUserId.startsWith("dev_"));
}

/**
 * Dev builds only: signs a relayed transaction as a dev member, standing in for
 * Turnkey signing in the member's browser. Refuses any wallet that isn't the
 * member's own dev wallet.
 */
export async function signAsDevMember(
  memberId: string,
  wallet: Address,
  message: ReadonlyUint8Array
): Promise<SignatureBytes> {
  const [row] = await db
    .select({ xUserId: users.xUserId })
    .from(users)
    .where(eq(users.id, memberId))
    .limit(1);
  if (!row || (await devWalletAddress(row.xUserId)) !== wallet) {
    throw new Error("Not this dev member's wallet");
  }
  return devSign(row.xUserId, message);
}
