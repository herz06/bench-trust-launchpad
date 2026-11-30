/**
 * "Don't show this again" under the warning before a buy (the user,
 * 2026-11-30, UI round 10): once a member ticks it and buys, this browser
 * buys without the pop-up. Kept in localStorage, and cleared at sign-out
 * (app/lib/session/member-notes.ts), so whoever signs in next on a shared
 * browser reads the warning again.
 */

/** The item's name in localStorage; "1" while the warning is skipped. */
export const BUY_WARNING_KEY = "bench-buy-warning-hidden";

/** What the note needs of `localStorage`: tests pass their own. */
export type BuyWarningStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): BuyWarningStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Whether this browser skips the warning before a buy. A browser without storage, or one that blocks it, never does. */
export function buyWarningHidden(
  storage: BuyWarningStorage | null = browserStorage()
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(BUY_WARNING_KEY) === "1";
  } catch {
    return false;
  }
}

/** Skips the warning from now on, in this browser; where storage is blocked, nothing is kept and it comes again. */
export function hideBuyWarning(
  storage: BuyWarningStorage | null = browserStorage()
): void {
  if (!storage) return;
  try {
    storage.setItem(BUY_WARNING_KEY, "1");
  } catch {
    // Blocked: the warning comes again.
  }
}
