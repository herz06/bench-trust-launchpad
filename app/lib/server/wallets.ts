import "server-only";
import { users } from "@bench-network/db";
import { isAddress, type Address } from "@solana/kit";
import { eq, inArray } from "drizzle-orm";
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

/** How many lookup hashes one statement names. */
const WALLETS_PER_READ = 1_000;

/**
 * The members that `walletAddresses` belong to, each found through its
 * wallet's keyed hash (Storage rule 6): by wallet, the member's internal id
 * and their token number. A wallet that is no member's is absent.
 *
 * One statement per thousand wallets, for callers that ask about every live
 * token's owner at once (token-directory.ts). What comes back pairs members
 * with wallets, so it is for the server's memory alone, like everything
 * here. If a statement fails, its error isn't passed on: drizzle writes a
 * failed statement's parameters into its message, and here those are the
 * wallets' lookup hashes.
 */
export async function membersForWallets(
  walletAddresses: readonly string[],
  database: Database = db
): Promise<Map<string, { id: string; tokenNumber: number }>> {
  const walletOf = new Map<string, string>();
  for (const wallet of walletAddresses)
    walletOf.set(walletLookupHash(wallet), wallet);
  const hashes = [...walletOf.keys()];
  const members = new Map<string, { id: string; tokenNumber: number }>();
  for (let i = 0; i < hashes.length; i += WALLETS_PER_READ) {
    let rows: {
      id: string;
      tokenNumber: number;
      walletLookupHash: string | null;
    }[];
    try {
      rows = await database
        .select({
          id: users.id,
          tokenNumber: users.tokenNumber,
          walletLookupHash: users.walletLookupHash,
        })
        .from(users)
        .where(
          inArray(users.walletLookupHash, hashes.slice(i, i + WALLETS_PER_READ))
        );
    } catch {
      throw new Error("wallets: the members could not be read");
    }
    for (const row of rows) {
      const wallet =
        row.walletLookupHash === null
          ? undefined
          : walletOf.get(row.walletLookupHash);
      if (wallet !== undefined)
        members.set(wallet, { id: row.id, tokenNumber: row.tokenNumber });
    }
  }
  return members;
}
