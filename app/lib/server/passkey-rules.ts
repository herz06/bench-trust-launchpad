/**
 * Which of a member's sign-in passkey rows count right now
 * (docs/connections-and-approvals.md, Wallet authority). Pure: the clock
 * comes in as `now`, and every check uses this one answer: which passkey a
 * sign-in may name, who an answer belongs to, the first one and stopping a
 * replacement.
 *
 * One passkey per member (decided 2026-11-28; migration 0019 holds it: one
 * active row per member). A new one comes only as a replacement, after X and
 * a code to the member's proven address: it waits until its date and then is
 * the member's passkey, even before that is written down, as a pull key's
 * replacement on-chain is (`usablePullKeys`). Until then it counts for
 * nothing, not even to approve or to stop: only the active one does. One
 * whose warning mail never went out (`announcedAt` null) counts for nothing
 * at all: it neither waits nor takes effect.
 *
 * A replacement written down as active before its date counts for nothing
 * either (the verification round's N-04): only the app's settlement makes
 * one active, at its date, so an active row whose date is still ahead was
 * written by someone else (the database lets a writer flip an announced
 * replacement early).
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
  /** When it was made, or a replacement asked for. */
  createdAt: Date;
};

export type EffectivePasskeys<Row extends PasskeyRow> = {
  /** The passkey that signs in, approves and stops: one, or none. */
  usable: Row[];
  /** A replacement that still waits, or null. */
  waiting: Row | null;
  /** A replacement whose date has passed but isn't written down yet, or null. */
  matured: Row | null;
};

/** Whether `row` is a passkey in use now: active, and, for a replacement, past its date. */
function inUse(row: PasskeyRow, now: Date): boolean {
  return (
    row.state === "active" &&
    (row.activatesAt === null || row.activatesAt <= now)
  );
}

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
    usable: rows.filter((row) => inUse(row, now)),
    waiting: pending,
    matured: null,
  };
}

/**
 * What to write so the stored state is the effective one: a matured
 * replacement taking effect, after the passkey it replaces is written down
 * as replaced (one active row per member, migration 0019).
 */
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
