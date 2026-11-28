import { MAX_PASSKEYS, PASSKEY_HOLD_MS } from "@/app/lib/passkeys/wire";

/**
 * Which of a member's sign-in passkeys count right now
 * (docs/connections-and-approvals.md, Wallet authority). Pure: the server's
 * clock comes in as `now`, and every check uses this one answer: which
 * passkeys a sign-in may name, who an answer belongs to, the limit of four,
 * the last passkey, the first one and stopping a replacement.
 *
 * A replacement (after every passkey was lost) waits until its date and then
 * is the only passkey, even before that is written down, as a pull key's
 * replacement on-chain is (`usablePullKeys`). Until then it counts for
 * nothing, not even to approve or to stop: only the active passkeys do.
 * One whose warning mail never went out (`announcedAt` null) counts for
 * nothing at all: it neither waits nor takes effect.
 *
 * A passkey added in Settings is held for its first 6 days (`heldUntil`;
 * the second review's H-05, decided 2026-11-27): it signs in at once, but
 * approves nothing, so one tap that adds a passkey (malware in the browser,
 * say) gets no pull key, no removal, no stop and no email change with it
 * for 6 days, while the "passkey added" mail tells the member. The member's
 * first passkey and a replacement are never held.
 */

export type PasskeyState =
  "active" | "pending" | "replaced" | "removed" | "cancelled";

export type PasskeyRow = {
  id: string;
  credentialId: string;
  state: PasskeyState;
  activatesAt: Date | null;
  /** When the mail that warns of a replacement went out; null before, and for other passkeys. */
  announcedAt: Date | null;
  /** When it was made: a passkey added in Settings approves nothing for its first 6 days. */
  createdAt: Date;
};

export type EffectivePasskeys<Row extends PasskeyRow> = {
  /** The passkeys that sign in, approve and stop. */
  usable: Row[];
  /** A replacement that still waits, or null. */
  waiting: Row | null;
  /** A replacement whose date has passed but isn't written down yet, or null. */
  matured: Row | null;
};

export function effectivePasskeys<Row extends PasskeyRow>(
  rows: readonly Row[],
  now: Date
): EffectivePasskeys<Row> {
  const pending =
    rows.find((row) => row.state === "pending" && row.announcedAt !== null) ??
    null;
  if (pending && pending.activatesAt && pending.activatesAt <= now)
    return { usable: [pending], waiting: null, matured: pending };
  return {
    usable: rows.filter((row) => row.state === "active"),
    waiting: pending,
    matured: null,
  };
}

/** What to write so the stored state is the effective one: a matured replacement taking effect. */
export function settlement(
  rows: readonly PasskeyRow[],
  now: Date
): { activate: string; replace: string[] } | null {
  const { matured } = effectivePasskeys(rows, now);
  if (!matured) return null;
  return {
    activate: matured.id,
    replace: rows.filter((row) => row.state === "active").map((row) => row.id),
  };
}

/** X alone sets up a member's first passkey only if they never had one (rows are never deleted). */
export function firstPasskeyAllowed(rows: readonly PasskeyRow[]): boolean {
  return rows.length === 0;
}

export function canAdd(rows: readonly PasskeyRow[], now: Date): boolean {
  return effectivePasskeys(rows, now).usable.length < MAX_PASSKEYS;
}

/** The last usable passkey can't be removed. */
export function canRemove(rows: readonly PasskeyRow[], now: Date): boolean {
  return effectivePasskeys(rows, now).usable.length >= 2;
}

/**
 * The member's first passkey: the oldest of their rows that isn't a
 * replacement, ended ones too (rows are never deleted). It was made with X
 * alone, at sign-up or a phase-1 member's first sign-in, so no passkey
 * approved it. A passkey added later is always made later than every row
 * before it (`addedAt`), whatever a server's clock says, so it is never
 * taken for the first.
 */
function firstRow(rows: readonly PasskeyRow[]): PasskeyRow | null {
  let first: PasskeyRow | null = null;
  for (const row of rows)
    if (
      row.activatesAt === null &&
      (!first ||
        row.createdAt < first.createdAt ||
        (row.createdAt.getTime() === first.createdAt.getTime() &&
          row.id < first.id))
    )
      first = row;
  return first;
}

/**
 * When a passkey added now is made: now, or a millisecond after the
 * member's latest row where a server's clock is behind that row's, so that
 * an added passkey is never older than the first (`heldUntil`).
 */
export function addedAt(rows: readonly PasskeyRow[], now: Date): Date {
  return new Date(
    Math.max(now.getTime(), ...rows.map((row) => row.createdAt.getTime() + 1))
  );
}

/**
 * Until when `row` approves nothing; null if it approves now. A passkey is
 * held while it is under 6 days old, unless it is the member's first row or
 * a replacement (one with `activatesAt`, which waited its own 7 days). A
 * held passkey still signs in, and counts as one of the member's passkeys
 * everywhere else.
 */
export function heldUntil(
  row: PasskeyRow,
  rows: readonly PasskeyRow[],
  now: Date
): Date | null {
  if (row.activatesAt !== null) return null;
  if (row.id === firstRow(rows)?.id) return null;
  const until = new Date(row.createdAt.getTime() + PASSKEY_HOLD_MS);
  return until > now ? until : null;
}

/** The usable passkeys that approve now: every one past its hold. */
export function approvingPasskeys<Row extends PasskeyRow>(
  rows: readonly Row[],
  now: Date
): Row[] {
  return effectivePasskeys(rows, now).usable.filter(
    (row) => heldUntil(row, rows, now) === null
  );
}

/**
 * Whether the usable passkey `passkeyId` can be removed: never the last,
 * and never the last that approves while the others are held. Otherwise
 * nothing could approve anything, a removal included, until a hold ends.
 */
export function canRemovePasskey(
  rows: readonly PasskeyRow[],
  passkeyId: string,
  now: Date
): boolean {
  const { usable } = effectivePasskeys(rows, now);
  if (usable.length < 2 || !usable.some((row) => row.id === passkeyId))
    return false;
  return approvingPasskeys(rows, now).some((row) => row.id !== passkeyId);
}

/** The usable passkey an answer names, by credential id, or null. */
export function usableByCredential<Row extends PasskeyRow>(
  rows: readonly Row[],
  credentialId: string,
  now: Date
): Row | null {
  return (
    effectivePasskeys(rows, now).usable.find(
      (row) => row.credentialId === credentialId
    ) ?? null
  );
}
