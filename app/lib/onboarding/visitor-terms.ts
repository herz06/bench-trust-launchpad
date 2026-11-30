/**
 * Bench's terms, accepted before signing in (UI round 10, 2026-11-30; the
 * user: "move accepting the terms to the very beginning, after entering the
 * site. Not after logging in").
 *
 * - **A visitor** meets the welcome in front of every page until they accept
 *   the terms as they stand now. This browser keeps which version it
 *   accepted, so the welcome doesn't come again, here.
 * - **Once they sign in,** the page records that acceptance for their account
 *   with Bench's own route (POST /api/onboarding/terms), as accepting after
 *   signing in did: the record per member and version stays the server's
 *   (`terms_acceptances`; docs/creator-withdrawal-model.md, Token creation,
 *   rule 3: signing up is the consent). This note only says what this
 *   browser was shown and accepted.
 * - **A member whose account doesn't hold the version** and whose browser
 *   didn't accept it (new terms, or a browser that keeps nothing) meets the
 *   welcome after signing in, as before.
 *
 * The note names nobody, so signing out keeps it, as the slippage setting
 * (app/lib/session/member-notes.ts).
 */

/** The item's name in localStorage; its value is the version accepted. */
export const VISITOR_TERMS_KEY = "bench-terms-accepted";

/** Told within this tab when the note is written ("storage" fires only in others). */
const NOTED_EVENT = "bench-terms-noted";

/** What the note needs of `localStorage`: tests pass their own. */
export type TermsNoteStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): TermsNoteStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Whether this browser accepted `version` of the terms. A browser without storage, or one that blocks it, accepted none. */
export function termsAcceptedHere(
  version: string,
  storage: TermsNoteStorage | null = browserStorage()
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(VISITOR_TERMS_KEY) === version;
  } catch {
    return false;
  }
}

/**
 * Notes that this browser accepted `version`, and tells this tab. Where
 * storage is blocked nothing is kept: the welcome comes again on the next
 * page, and after signing in.
 */
export function noteTermsAccepted(
  version: string,
  storage: TermsNoteStorage | null = browserStorage()
): void {
  if (storage) {
    try {
      storage.setItem(VISITOR_TERMS_KEY, version);
    } catch {
      // Blocked: nothing is kept.
    }
  }
  try {
    globalThis.dispatchEvent?.(new Event(NOTED_EVENT));
  } catch {
    // No window to tell (a test, or a server).
  }
}

/** For useSyncExternalStore: calls `changed` when the note may have changed, in this tab or another. */
export function subscribeTermsNote(changed: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === VISITOR_TERMS_KEY) changed();
  };
  globalThis.addEventListener?.("storage", onStorage);
  globalThis.addEventListener?.(NOTED_EVENT, changed);
  return () => {
    globalThis.removeEventListener?.("storage", onStorage);
    globalThis.removeEventListener?.(NOTED_EVENT, changed);
  };
}

/**
 * What the page does about the terms:
 * - `visitor`: nobody is signed in and this browser hasn't accepted these
 *   terms: the welcome, before signing in.
 * - `record`: a member whose account doesn't hold these terms, in a browser
 *   that accepted them before they signed in: the page records them.
 * - `member`: a member whose account doesn't hold these terms, in a browser
 *   that didn't accept them: the welcome, after signing in.
 * - `null`: nothing.
 */
export type TermsStep = "visitor" | "record" | "member" | null;

export function termsStepOf(input: {
  signedIn: boolean;
  /** Whether the member's account holds the terms as they stand now. */
  memberAccepted: boolean;
  /** Whether this browser accepted them (termsAcceptedHere). */
  acceptedHere: boolean;
}): TermsStep {
  if (!input.signedIn) return input.acceptedHere ? null : "visitor";
  if (input.memberAccepted) return null;
  return input.acceptedHere ? "record" : "member";
}
