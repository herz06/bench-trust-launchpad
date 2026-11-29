/**
 * The addresses of the sign-in's own pages, in a file with no imports, so
 * the sign-up's gates, which stand on every page (sign-up-gates.tsx), can
 * name them without loading the passkeys' code. These pages stand outside
 * those gates. `STOP_PAGE` is wire.ts's `STOP_PAGE_PATH`, the address the
 * replacement mail links to; a test keeps the two the same.
 */

/** The page X sends the member back to (phase 1's callback path, registered with the X app). */
export const SIGN_IN_PAGE_PATH = "/auth/turnkey/callback";

/** The stop page for a new passkey (wire.ts `STOP_PAGE_PATH`). */
export const STOP_PAGE = "/passkey/stop";

/**
 * The page the mail to a replaced address links to (mailer.ts:
 * emailUndoUrl), which changes the address back (the verification round's
 * R-H-08-V1). Signed out too.
 */
export const EMAIL_UNDO_PAGE = "/email/undo";
