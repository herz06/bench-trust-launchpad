import { MAX_PASSKEYS } from "@/app/lib/passkeys/wire";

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
