/**
 * Turnkey's refusals for its rate and for the monthly signing quota, as the
 * SDK raises them (the verification round's N-01): on the server, where
 * `@turnkey/sdk-server` throws them as they come, and in the browser, where
 * `@turnkey/core` wraps them in a TurnkeyError of its own ("Failed to sign
 * transaction") whose `cause` is the request's error. One module for both,
 * so the server's throttle, its alerts and the browser's reports call the
 * same answers the same thing.
 *
 * What Turnkey answers (docs.turnkey.com/reference/rate-limits and
 * /api-reference/overview/errors, read offline 2026-11-28): HTTP 429.
 * - With a JSON body the SDK throws "Turnkey error <gRPC code>: <message>
 *   (Details: [...])", its `code` the gRPC code (8, RESOURCE_EXHAUSTED) and
 *   its `details` holding a `turnkeyErrorCode` where Turnkey gives one
 *   (RATE_LIMIT_EXCEEDED, SIGNING_QUOTA_EXCEEDED). Without one, "429
 *   Too Many Requests".
 * - The rate: "Too many requests ...", "Resource exhausted; please wait a
 *   minute ...", "... has been rate limited ...".
 * - The quota: "... over its allotted quota ...". The test organization's
 *   answer starts "Resource exhausted: Signing is disabled because your
 *   organization is over its allotted quota" (2026-11-27), so the quota is
 *   read first.
 * - Also a 429 with code 8, and neither: "user has exceeded maximum
 *   authenticators" (or long-lived, short-lived API keys), one user's own
 *   limits. Waiting doesn't help those, and they say nothing of the rate.
 */

export type TurnkeyRefusal = "rate" | "quota";

/** The gRPC status of a refusal for an exhausted resource. */
const RESOURCE_EXHAUSTED = 8;
const QUOTA_MESSAGE = /allotted quota/i;
const RATE_MESSAGE =
  /resource exhausted|too many requests|has been rate limited/i;
const OWN_LIMIT_MESSAGE = /exceeded maximum/i;
/** How deep the causes go: `@turnkey/core` wraps once, a caller may again. */
const MAX_CAUSES = 5;

type ErrorLike = {
  message?: unknown;
  code?: unknown;
  statusCode?: unknown;
  details?: unknown;
  cause?: unknown;
};

/** The `turnkeyErrorCode`s in an error's details, as Turnkey sends them. */
function turnkeyErrorCodes(details: unknown): string[] {
  if (!Array.isArray(details)) return [];
  return details.flatMap((detail) =>
    detail &&
    typeof detail === "object" &&
    typeof (detail as { turnkeyErrorCode?: unknown }).turnkeyErrorCode ===
      "string"
      ? [(detail as { turnkeyErrorCode: string }).turnkeyErrorCode]
      : []
  );
}

function refusalOf(error: ErrorLike): TurnkeyRefusal | null {
  const message = typeof error.message === "string" ? error.message : "";
  const codes = turnkeyErrorCodes(error.details);
  if (QUOTA_MESSAGE.test(message) || codes.includes("SIGNING_QUOTA_EXCEEDED"))
    return "quota";
  if (codes.includes("RATE_LIMIT_EXCEEDED")) return "rate";
  if (OWN_LIMIT_MESSAGE.test(message)) return null;
  if (
    error.code === RESOURCE_EXHAUSTED ||
    error.statusCode === 429 ||
    /^429\b/.test(message) ||
    RATE_MESSAGE.test(message)
  )
    return "rate";
  return null;
}

/**
 * Whether `error`, or an error it was caused by, is Turnkey refusing for its
 * rate ("rate") or for the monthly signing quota ("quota"); null for
 * anything else.
 */
export function turnkeyRefusal(error: unknown): TurnkeyRefusal | null {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSES; depth++) {
    if (!current || typeof current !== "object") return null;
    const refusal = refusalOf(current as ErrorLike);
    if (refusal) return refusal;
    current = (current as ErrorLike).cause;
  }
  return null;
}

/** The browser's Turnkey calls a member's report names (turnkey/signer.ts). */
export const BROWSER_TURNKEY_CALLS = [
  "fetchWallets",
  "signTransaction",
] as const;
export type BrowserTurnkeyCall = (typeof BROWSER_TURNKEY_CALLS)[number];

/** Where a member's browser reports a refusal (app/api/turnkey/refused). */
export const TURNKEY_REFUSAL_ROUTE = "/api/turnkey/refused";
