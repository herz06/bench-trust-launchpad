import "server-only";
import { randomBytes } from "node:crypto";
import { keyedHash, sameText } from "./passkey-crypto";

/**
 * A member's proven address (the verification round's N-04 and R-H-08;
 * migration 0019's `users.email_mac`): the address Bench's own code
 * confirmed, bound under the server's key to the member, to the moment it
 * was confirmed and to the address's epoch. Codes go only to it.
 *
 * - **Written only by a confirmation:** the sign-up's (onboarding.ts:
 *   confirmSignUp), a change's in Settings (account-settings.ts:
 *   confirmEmailChange) and an undo from the replaced address
 *   (`undoEmailChange`). Each writes the address, its confirmation time, the
 *   address's next epoch and this MAC in one statement, under the member's
 *   row lock. A confirmation proves the address its code was mailed to, and
 *   no other: the code's hash covers it (onboarding.ts: emailCodeHash; the
 *   follow-up round's 02-1).
 * - **What it keeps out:** a writer of the database without the server's key
 *   can put any address in `users.email`, but its MAC doesn't hold, so no
 *   lost-passkey code goes to the writer's inbox; nor to an address phase 1
 *   backfilled without a code (migration 0001), nor to one confirmed before
 *   this rule (no MAC): those are confirmed once more in Settings, where the
 *   member types the address (the re-check round's T-02-1-V1).
 * - **Bench never offers an address it didn't write** (T-02-1-V1): a writer
 *   who puts a look-alike of the member's address on file mustn't have Bench
 *   ask the member to confirm it. So Settings never sends the browser an
 *   address on file Bench hasn't proven (account-settings.ts:
 *   accountSettings: only that there is one), and its "Confirm it" opens an
 *   empty field. An address a code waits at carries a MAC of its own, over
 *   the member, the address and when the code went out
 *   (`pendingEmailMacOf`, label `bench-pending-email-v1`, migration 0019's
 *   `users.pending_email_mac`), written with every code Bench mails there:
 *   one without it (`waitingAddress`) is neither shown, in Settings or the
 *   sign-up, nor sent a new code. A finished sign-up stays finished for
 *   every role (migration 0019's member trigger), so a writer can't open it
 *   again either. What is left to such a writer is a member who types the
 *   writer's address themselves, and an earlier waiting change of the
 *   member's own written back with its MAC (the follow-up round's 01-8: the
 *   MAC covers when its code went out, not when it runs out).
 * - **An earlier proof holds no more** (the follow-up round's F-R-H-08-V2):
 *   each confirmation and each undo moves `users.email_epoch` on by one, the
 *   MAC covers it, and the database lets it only move on, one at a time
 *   (migration 0019's member trigger). So an (address, time, MAC) read
 *   earlier and written back, from a backup or after the member left that
 *   address, proves nothing.
 * - **A notice, which carries no code, goes further** (the follow-up
 *   round's F-H003-V1 and 02-5): to the proven address, or where Bench
 *   proved none, to the address on file, confirmed or not (`noticeAddress`).
 *   A phase-1 member, whose address counts as unconfirmed, is still told of
 *   a first passkey made with their X account. A writer who puts their own
 *   address there gets the notice instead of the member: the member hears
 *   nothing, as when a writer removes the proof. The mail without which
 *   Bench approves no pull key's replacement is no such notice: it goes
 *   only to the proven address, and a member without one gets no approval
 *   (the verification round's N-22, kept: the re-check round's 01-5).
 * - **A new address waits** (R-H-08-V1): one confirmed less than 7 days ago
 *   gets no lost-passkey code while the member has a usable passkey
 *   (`newAddressWaitsUntil`), and the address it replaced, if Bench proved
 *   it at least 7 days before, can change it back for those 7 days with the
 *   link mailed to it (`emailUndoHash`). A replaced address proven less than
 *   7 days ago gets the notice without a link (the re-check round's
 *   T-F-R-H-08-V1): whoever put it there minutes ago can't undo the
 *   member's correction.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a newly confirmed address gets no lost-passkey code while the member has a passkey, and how long the replaced one can undo it. */
export const NEW_ADDRESS_WAIT_MS = 7 * DAY_MS;

/** The columns of a member's row that make their proven address. */
export type AddressColumns = {
  email: string | null;
  emailVerifiedAt: Date | null;
  emailMac: string | null;
  /** The address's epoch (`users.email_epoch`): moved on by every confirmation and undo. */
  emailEpoch: number;
};

/**
 * The MAC Bench writes with a confirmed address: over the member, the
 * address as stored, when it was confirmed (to the millisecond) and the
 * address's epoch.
 */
export function emailMacOf(
  memberId: string,
  email: string,
  confirmedAt: Date,
  epoch: number
): string {
  return keyedHash(
    "bench-email-v1",
    JSON.stringify([
      memberId.toLowerCase(),
      email,
      confirmedAt.getTime(),
      epoch,
    ])
  );
}

/**
 * What a confirmation writes: the address, when, the address's next epoch
 * (one past `epoch`, the one the member's row holds now, read under its
 * lock) and the MAC over all of them.
 */
export function confirmedAddress(
  memberId: string,
  email: string,
  confirmedAt: Date,
  epoch: number
): AddressColumns & { email: string } {
  const next = epoch + 1;
  return {
    email,
    emailVerifiedAt: confirmedAt,
    emailEpoch: next,
    emailMac: emailMacOf(memberId, email, confirmedAt, next),
  };
}

/**
 * The member's address if Bench's own confirmation of it holds, at the
 * address's epoch now, compared in constant time; null for none, for one
 * written without the server's key, for one confirmed before addresses had a
 * MAC, and for an earlier proof written back.
 */
export function provenEmail(
  memberId: string,
  row: AddressColumns
): string | null {
  if (!row.email || !row.emailVerifiedAt || !row.emailMac) return null;
  return sameText(
    row.emailMac,
    emailMacOf(memberId, row.email, row.emailVerifiedAt, row.emailEpoch)
  )
    ? row.email
    : null;
}

/** The columns of a member's row that make the address a code waits at. */
export type WaitingColumns = {
  pendingEmail: string | null;
  emailCodeSentAt: Date | null;
  /** `users.pending_email_mac`: written with every code Bench mails to `pendingEmail`. */
  pendingEmailMac: string | null;
};

/**
 * The MAC Bench writes with every code it mails to a waiting address (the
 * re-check round's T-02-1-V1): over the member, the address as stored in
 * `pending_email` and when the code went out (to the millisecond), under a
 * label of its own.
 */
export function pendingEmailMacOf(
  memberId: string,
  email: string,
  sentAt: Date
): string {
  return keyedHash(
    "bench-pending-email-v1",
    JSON.stringify([memberId.toLowerCase(), email, sentAt.getTime()])
  );
}

/**
 * The address a code waits at, if Bench wrote it there with the code it
 * mailed: its MAC holds for this member, this address and the code's send
 * time, compared in constant time. null for none, and for one written
 * without the server's key, which Bench neither shows nor sends a new code
 * (T-02-1-V1).
 */
export function waitingAddress(
  memberId: string,
  row: WaitingColumns
): string | null {
  if (!row.pendingEmail || !row.emailCodeSentAt || !row.pendingEmailMac)
    return null;
  return sameText(
    row.pendingEmailMac,
    pendingEmailMacOf(memberId, row.pendingEmail, row.emailCodeSentAt)
  )
    ? row.pendingEmail
    : null;
}

/**
 * Where a notice that carries no code or secret goes (the follow-up round's
 * F-H003-V1 and 02-5): the member's proven address, or, where Bench proved
 * none, the address on file, confirmed or not. null only where the row
 * holds no address at all. Never an address a change waits for.
 */
export function noticeAddress(
  memberId: string,
  row: AddressColumns
): string | null {
  return provenEmail(memberId, row) ?? (row.email || null);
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
