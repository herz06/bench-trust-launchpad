import "server-only";
import { users } from "@bench-network/db";
import { asc, isNotNull } from "drizzle-orm";
import { db, type Database } from "./db";
import { TurnkeyDriftError, WalletMismatchError } from "./turnkey-wallet";
import { openWallet, type WalletDetails } from "./wallet-crypto";

/**
 * The go-live sweep (docs/connections-and-approvals.md, Wallet authority):
 * every member with a wallet, checked against Turnkey's record without a
 * sign-in, the drift check included (turnkey-wallet.ts,
 * assertOnlyBenchCredentials). Sign-in runs the same check for each member
 * it lets in; the sweep finds what a session from before the signing-only
 * profile could have added, for members who don't sign in. Read-only: it
 * changes nothing at Turnkey or in Bench's database.
 *
 * The pairing of member and wallet stays in memory: the result names
 * members by internal id only.
 */

export type SweptMember = {
  id: string;
  xUserId: string;
  wallet: WalletDetails;
};

export type DriftSweepResult = {
  checked: number;
  /** A way in Bench didn't make: another user, login, authenticator, MFA policy or lasting key. */
  drifted: string[];
  /** Turnkey's record isn't the member's saved wallet. */
  mismatched: string[];
  /** Not checked: Turnkey or the network failed. */
  failed: string[];
};

export async function sweepTurnkeyDrift(deps: {
  members: () => Promise<readonly SweptMember[]>;
  check: (member: { xUserId: string; wallet: WalletDetails }) => Promise<void>;
  onFailure?: (id: string, error: unknown) => void;
}): Promise<DriftSweepResult> {
  const result: DriftSweepResult = {
    checked: 0,
    drifted: [],
    mismatched: [],
    failed: [],
  };
  for (const member of await deps.members()) {
    try {
      await deps.check({ xUserId: member.xUserId, wallet: member.wallet });
      result.checked++;
    } catch (error) {
      if (error instanceof TurnkeyDriftError) result.drifted.push(member.id);
      else if (error instanceof WalletMismatchError)
        result.mismatched.push(member.id);
      else {
        result.failed.push(member.id);
        deps.onFailure?.(member.id, error);
      }
    }
  }
  return result;
}

/** Every member with a wallet, in id order, their wallets opened in memory. */
export async function membersWithWallets(
  database: Database = db
): Promise<SweptMember[]> {
  const rows = await database
    .select({
      id: users.id,
      xUserId: users.xUserId,
      walletCiphertext: users.walletCiphertext,
    })
    .from(users)
    .where(isNotNull(users.walletCiphertext))
    .orderBy(asc(users.id));
  return rows.map((row) => ({
    id: row.id,
    xUserId: row.xUserId,
    wallet: openWallet(row.xUserId, row.walletCiphertext!),
  }));
}
