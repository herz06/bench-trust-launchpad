/**
 * "Don't show this again" under the warning before a buy (the user,
 * 2026-11-30, UI round 10), and since 2026-12-02 under the one before a
 * deposit into a trusted sale ("also a Dont show this again box"): once a
 * member ticks it and goes on, this browser skips that pop-up. Kept in
 * localStorage, and cleared at sign-out (app/lib/session/member-notes.ts),
 * so whoever signs in next on a shared browser reads the warnings again.
 */

/** The item's name in localStorage; "1" while the warning before a buy is skipped. */
export const BUY_WARNING_KEY = "bench-buy-warning-hidden";
/** The same for the warning before a deposit (sale-view.tsx). */
export const DEPOSIT_WARNING_KEY = "bench-deposit-warning-hidden";

export type WarningKey = typeof BUY_WARNING_KEY | typeof DEPOSIT_WARNING_KEY;

/** What the note needs of `localStorage`: tests pass their own. */
export type WarningStorage = Pick<Storage, "getItem" | "setItem">;
export type BuyWarningStorage = WarningStorage;

function browserStorage(): WarningStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Whether this browser skips that warning. A browser without storage, or one that blocks it, never does. */
export function warningHidden(
  key: WarningKey,
  storage: WarningStorage | null = browserStorage()
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Skips that warning from now on, in this browser; where storage is blocked, nothing is kept and it comes again. */
export function hideWarning(
  key: WarningKey,
  storage: WarningStorage | null = browserStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(key, "1");
  } catch {
    // Blocked: the warning comes again.
  }
}

/** Whether this browser skips the warning before a buy. */
export function buyWarningHidden(storage?: WarningStorage | null): boolean {
  return warningHidden(BUY_WARNING_KEY, storage);
}

/** Skips the warning before a buy from now on, in this browser. */
export function hideBuyWarning(storage?: WarningStorage | null): void {
  hideWarning(BUY_WARNING_KEY, storage);
}

/** Whether this browser skips the warning before a deposit. */
export function depositWarningHidden(storage?: WarningStorage | null): boolean {
  return warningHidden(DEPOSIT_WARNING_KEY, storage);
}

/** Skips the warning before a deposit from now on, in this browser. */
export function hideDepositWarning(storage?: WarningStorage | null): void {
  hideWarning(DEPOSIT_WARNING_KEY, storage);
}
