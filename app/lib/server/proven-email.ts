import "server-only";
import { randomBytes } from "node:crypto";
import { keyedHash, sameText } from "./passkey-crypto";

/**
 * A member's proven address (the verification round's N-04 and R-H-08;
 * migration 0019's `users.email_mac`): the address Bench's own code
 * confirmed, bound under the server's key to the member and to the moment
 * it was confirmed. Codes and security notices go only to it.
 *
 * - **Written only by a confirmation:** the sign-up's (onboarding.ts:
 *   confirmSignUp), a change's in Settings (account-settings.ts:
 *   confirmEmailChange) and an undo from the replaced address
 *   (`undoEmailChange`). Each writes the address, its confirmation time and
 *   this MAC in one statement.
 * - **What it keeps out:** a writer of the database without the server's key
 *   can put any address in `users.email`, but its MAC doesn't hold, so no
 *   lost-passkey code, no "a new passkey was requested" and no other notice
 *   goes to the writer's inbox; nor to an address phase 1 backfilled without
 *   a code (migration 0001), nor to one confirmed before this rule (no MAC):
 *   those are confirmed once more in Settings.
 * - **A new address waits** (R-H-08-V1): one confirmed less than 7 days ago
 *   gets no lost-passkey code while the member has a usable passkey
 *   (`newAddressWaitsUntil`), and the address it replaced can change it back
 *   for those 7 days with the link mailed to it (`emailUndoHash`).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a newly confirmed address gets no lost-passkey code while the member has a passkey, and how long the replaced one can undo it. */
export const NEW_ADDRESS_WAIT_MS = 7 * DAY_MS;

/** The columns of a member's row that make their proven address. */
export type AddressColumns = {
  email: string | null;
  emailVerifiedAt: Date | null;
  emailMac: string | null;
};

/** The MAC Bench writes with a confirmed address: over the member, the address as stored, and when it was confirmed (to the millisecond). */
export function emailMacOf(
  memberId: string,
  email: string,
  confirmedAt: Date
): string {
  return keyedHash(
    "bench-email-v1",
    JSON.stringify([memberId.toLowerCase(), email, confirmedAt.getTime()])
  );
}

/** What a confirmation writes: the address, when, and the MAC over both. */
export function confirmedAddress(
  memberId: string,
  email: string,
  confirmedAt: Date
): AddressColumns & { email: string } {
  return {
    email,
    emailVerifiedAt: confirmedAt,
    emailMac: emailMacOf(memberId, email, confirmedAt),
  };
}

/**
 * The member's address if Bench's own confirmation of it holds, compared in
 * constant time; null for none, for one written without the server's key,
 * and for one confirmed before addresses had a MAC.
 */
export function provenEmail(
  memberId: string,
  row: AddressColumns
): string | null {
  if (!row.email || !row.emailVerifiedAt || !row.emailMac) return null;
  return sameText(
    row.emailMac,
    emailMacOf(memberId, row.email, row.emailVerifiedAt)
  )
    ? row.email
    : null;
}

/**
 * Until when the proven address gets no lost-passkey code while the member
 * has a usable passkey: 7 days after it was confirmed. null once those days
 * are over, or for no proven address.
 */
export function newAddressWaitsUntil(
  memberId: string,
  row: AddressColumns,
  now: Date
): Date | null {
  if (provenEmail(memberId, row) === null || !row.emailVerifiedAt) return null;
  const until = new Date(row.emailVerifiedAt.getTime() + NEW_ADDRESS_WAIT_MS);
  return until > now ? until : null;
}

/** A new undo link's token: 32 random bytes, base64url. Mailed, never stored. */
export function newUndoToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * What is stored of an undo link: the keyed hash of its token, bound to the
 * member, the address it gives back and its deadline, so that a writer who
 * changes the stored address or deadline makes the link worthless.
 */
export function emailUndoHash(
  memberId: string,
  address: string,
  until: Date,
  token: string
): string {
  return keyedHash(
    "bench-email-undo-v1",
    JSON.stringify([memberId.toLowerCase(), address, until.getTime(), token])
  );
}
