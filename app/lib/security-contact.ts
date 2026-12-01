/**
 * Where a security weakness in Bench is reported (the user, 2026-12-01:
 * "what is the securoty contact address? an email? then put
 * erik@bench.markets"; docs/docs-index.md, step 29). The terms name the
 * address (app/lib/onboarding/terms.ts, Acceptable use), and the site
 * publishes it at /.well-known/security.txt, where researchers and their
 * tools look for it (RFC 9116).
 *
 * Shared with the page: no server-only code.
 */

/** The address a report goes to. */
export const SECURITY_CONTACT = "erik@bench.markets";

/**
 * How long the published file says it may be relied on, counted from the
 * moment it is asked for: RFC 9116 wants an end, and recommends one less
 * than a year away. The site answers it afresh on every request, so the
 * file never runs out while the site runs.
 */
export const SECURITY_TXT_DAYS = 180;

/**
 * The site's security.txt as of `now` (RFC 9116): who to write to, until
 * when the file holds, and the language to write in. `Contact` and
 * `Expires` are the two fields the RFC requires.
 */
export function securityTxt(now: Date): string {
  const expires = new Date(now.getTime() + SECURITY_TXT_DAYS * 86_400_000);
  return [
    `Contact: mailto:${SECURITY_CONTACT}`,
    // Whole seconds, as the RFC's own example writes the time.
    `Expires: ${expires.toISOString().replace(/\.\d{3}Z$/, "Z")}`,
    "Preferred-Languages: en",
    "",
  ].join("\n");
}
