/**
 * "Replace my passkey" in Settings (decided 2026-11-28, one passkey per
 * member): the member is signed out and signs in with X again, and the
 * sign-in page opens the passkey's step on the replacement, the same path as
 * a lost passkey's (sign-in-steps.ts). What carries that across the trip to
 * X is a note in this tab's sessionStorage, read once, and only while
 * fresh. It names nobody. No DOM beyond storage, no server-only code.
 */

export const REPLACE_INTENT_KEY = "bench-replace-passkey";

/** How long the note counts: a trip to X and back takes less. */
export const REPLACE_INTENT_MS = 15 * 60_000;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

function tabStorage(): Storage | null {
  try {
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

/** Notes that the next sign-in in this tab is to replace the passkey. */
export function noteReplaceIntent(
  now = Date.now(),
  storage: Storage | null = tabStorage()
): void {
  try {
    storage?.setItem(REPLACE_INTENT_KEY, String(now));
  } catch {
    // Storage blocked: the step opens as usual, and "Lost your passkey?" is one press.
  }
}

/** Whether this sign-in is to replace the passkey: the note, taken once, and only while fresh. */
export function takeReplaceIntent(
  now = Date.now(),
  storage: Storage | null = tabStorage()
): boolean {
  try {
    const noted = Number(storage?.getItem(REPLACE_INTENT_KEY));
    storage?.removeItem(REPLACE_INTENT_KEY);
    return (
      Number.isFinite(noted) &&
      noted > 0 &&
      noted <= now + 60_000 &&
      now - noted < REPLACE_INTENT_MS
    );
  } catch {
    return false;
  }
}
