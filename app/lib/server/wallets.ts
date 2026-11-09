import "server-only";
import { users } from "@bench-network/db";
import { isAddress, type Address } from "@solana/kit";
import { eq } from "drizzle-orm";
import { db, type Database } from "./db";
import {
  openWallet,
  walletLookupHash,
  type WalletDetails,
} from "./wallet-crypto";

/**
 * The only ways from a member to their wallet and back
 * (docs/connections-and-approvals.md, Storage rules 4-6, and Opening tokens
 * safely). One member row in, one wallet out: the wallet comes from decrypting
 * that row, and the ciphertext only opens with that member's X account id.
 *
 * The pairing lives in memory only: callers never log it, store it next to the
 * member, or send it to another member's browser.
 */

/**
 * The member's wallet details (Turnkey sub-organization, wallet and address);
 * null if there's no such member or they have no wallet yet.
 */
export async function memberWalletDetails(
  userId: string,
  database: Database = db
): Promise<WalletDetails | null> {
  const [row] = await database
    .select({
      xUserId: users.xUserId,
      walletCiphertext: users.walletCiphertext,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row?.walletCiphertext) return null;
  return openWallet(row.xUserId, row.walletCiphertext);
}

/** The member's Solana wallet; null if there's no such member or they have no wallet yet. */
export async function memberWallet(
  userId: string,
  database: Database = db
): Promise<Address | null> {
  const details = await memberWalletDetails(userId, database);
  if (!details) return null;
  return isAddress(details.walletAddress) ? details.walletAddress : null;
}

/** The member a wallet belongs to, found through its keyed hash; null if none. */
export async function memberIdForWallet(
  walletAddress: string,
  database: Database = db
): Promise<string | null> {
  const [row] = await database
    .select({ id: users.id })
    .from(users)
    .where(eq(users.walletLookupHash, walletLookupHash(walletAddress)))
    .limit(1);
  return row?.id ?? null;
}
