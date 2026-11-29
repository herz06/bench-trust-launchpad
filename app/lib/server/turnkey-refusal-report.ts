import "server-only";
import {
  BROWSER_TURNKEY_CALLS,
  type BrowserTurnkeyCall,
  type TurnkeyRefusal,
} from "../turnkey/refusals";
import { bodyTooLarge, readJsonBody } from "./read-body";
import { refusalAlertLine } from "./turnkey-alerts";

/**
 * POST /api/turnkey/refused with `{ refusal, call }` (the route file passes
 * the real dependencies; tests pass their own): a member's browser telling
 * Bench that Turnkey refused one of its calls for the rate ("rate") or the
 * signing quota ("quota"), `call` being "fetchWallets" or "signTransaction"
 * (../turnkey/refusal-report.ts; the verification round's N-01). Those calls
 * go from the browser to Turnkey, so this is the only way Bench learns of
 * them. The answer is an alert line (turnkey-alerts.ts) naming the member
 * from their session and their sub-organization, so the one whose report it
 * is can be found, and so the alerts show how many members a flood hits.
 *
 * - A session is required, from Bench's own pages (its Origin, as every
 *   POST's), and each member may report a limited number of times; the
 *   process writes at most so many such lines a minute in all, and says how
 *   many it left out in the next line.
 * - The body is two known words, at most REFUSAL_REPORT_MAX_BYTES: nothing
 *   else is read or written. A member who reports falsely names only
 *   themselves.
 * - 204 on success; otherwise `{ error: { code, message } }`. Every answer
 *   is `private, no-store`. Nothing else is logged.
 */

/** A report's body: two short words and their JSON. */
export const REFUSAL_REPORT_MAX_BYTES = 256;

export type RefusalReportDependencies = {
  /** Whether the request comes from Bench's own pages (same-origin.ts: its Origin). */
  sameOrigin(request: Request): boolean;
  /** The signed-in member, from their session; null when nobody is signed in. */
  sessionUser(): Promise<{ id: string } | null>;
  /** Whether this member may report again now (a rate limit per member). */
  allow(memberId: string): boolean;
  /** The member's Turnkey sub-organization, from their wallet row; null without one. */
  subOrganizationOf(memberId: string): Promise<string | null>;
  /** Where the alert line goes (the process's budget of lines included). */
  alert(line: string): void;
};

const PRIVATE = { "cache-control": "private, no-store" };

type ErrorCode =
  "forbidden" | "signed_out" | "rate_limited" | "bad_request" | "unavailable";

function errorResponse(status: number, code: ErrorCode, message: string) {
  return Response.json(
    { error: { code, message } },
    { status, headers: PRIVATE }
  );
}

const REFUSALS: readonly string[] = [
  "rate",
  "quota",
] satisfies TurnkeyRefusal[];

/** The report, if the body is exactly one. */
function reportOf(
  body: unknown
): { refusal: TurnkeyRefusal; call: BrowserTurnkeyCall } | null {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return null;
  const { refusal, call, ...rest } = body as Record<string, unknown>;
  if (Object.keys(rest).length > 0) return null;
  if (typeof refusal !== "string" || !REFUSALS.includes(refusal)) return null;
  if (
    typeof call !== "string" ||
    !(BROWSER_TURNKEY_CALLS as readonly string[]).includes(call)
  )
    return null;
  return {
    refusal: refusal as TurnkeyRefusal,
    call: call as BrowserTurnkeyCall,
  };
}

/** POST /api/turnkey/refused (see above). */
export async function handleTurnkeyRefusalReport(
  request: Request,
  deps: RefusalReportDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(403, "forbidden", "Report from Bench's own page");
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    if (!deps.allow(member.id))
      return errorResponse(
        429,
        "rate_limited",
        "Too many reports. Try again later."
      );
    const body = await readJsonBody(request, REFUSAL_REPORT_MAX_BYTES);
    if (body.tooLarge) return bodyTooLarge();
    const report = reportOf(body.value);
    if (!report)
      return errorResponse(
        400,
        "bad_request",
        'Expected { refusal: "rate" | "quota", call: "fetchWallets" | "signTransaction" }'
      );
    let subOrganizationId: string | null = null;
    try {
      subOrganizationId = await deps.subOrganizationOf(member.id);
    } catch {
      // Named without it: the member's id still says whose report it is.
    }
    deps.alert(
      refusalAlertLine({
        refusal: report.refusal,
        call: report.call,
        source: "browser",
        member: { memberId: member.id, subOrganizationId },
      })
    );
    return new Response(null, { status: 204, headers: PRIVATE });
  } catch {
    console.error("[turnkey] a refusal report failed");
    return errorResponse(503, "unavailable", "Try again later");
  }
}

/**
 * At most `perMinute` lines a minute through `write`; the rest are counted,
 * and the next line written says how many were left out since. Keeps a
 * flood of reports (many members at once) from flooding the log.
 */
export function lineBudget(
  write: (line: string) => void,
  perMinute: number,
  now: () => number = () => performance.now()
): (line: string) => void {
  let windowStart = -Infinity;
  let written = 0;
  let left = 0;
  return (line) => {
    const at = now();
    if (at - windowStart >= 60_000 || at < windowStart) {
      windowStart = at;
      written = 0;
    }
    if (written >= perMinute) {
      left++;
      return;
    }
    written++;
    write(left > 0 ? `${line} (${left} more not logged before this)` : line);
    left = 0;
  };
}
