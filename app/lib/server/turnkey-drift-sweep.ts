import "server-only";
import { users } from "@bench-network/db";
import { asc, isNotNull } from "drizzle-orm";
import { db, type Database } from "./db";
import { withTurnkeyMember } from "./turnkey-alerts";
import {
  TurnkeyDriftError,
  WalletMismatchError,
  type WalletCheckOptions,
} from "./turnkey-wallet";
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
 * Its rules are sign-in's (`driftSweepRules`; the verification round's
 * N-18): at most one live key, and that one a login made under Bench's
 * profile. So it names every member the X step would refuse, phase 1's
 * among them (docs/connections-and-approvals.md, section 3, item 9), and
 * why: more than one live key, or a key that isn't one of Bench's sessions,
 * which lasts until it expires.
 *
 * The pairing of member and wallet stays in memory: the result names
 * members by internal id only, and Turnkey's refusals during a member's
 * check name them by id and sub-organization (turnkey-alerts.ts).
 */

/** The drift check's rules in the sweep: sign-in's (turnkey-wallet.ts, checkTurnkeyWallet). */
export function driftSweepRules(sessionProfileId: string): WalletCheckOptions {
  return { maxLiveKeys: 1, sessionProfileId };
}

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
  check: (member: {
    memberId: string;
    xUserId: string;
    wallet: WalletDetails;
  }) => Promise<void>;
  onFailure?: (id: string, error: unknown) => void;
  /** Why a member's record isn't clean: the drift check's words, which name nothing of theirs. */
  onDrift?: (id: string, reason: string) => void;
}): Promise<DriftSweepResult> {
  const result: DriftSweepResult = {
    checked: 0,
    drifted: [],
    mismatched: [],
    failed: [],
  };
  for (const member of await deps.members()) {
    try {
      await withTurnkeyMember(
        {
          memberId: member.id,
          subOrganizationId: member.wallet.turnkeySubOrganizationId || null,
        },
        () =>
          deps.check({
            memberId: member.id,
            xUserId: member.xUserId,
            wallet: member.wallet,
          })
      );
      result.checked++;
    } catch (error) {
      if (error instanceof TurnkeyDriftError) {
        result.drifted.push(member.id);
        deps.onDrift?.(member.id, error.message);
      } else if (error instanceof WalletMismatchError)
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
