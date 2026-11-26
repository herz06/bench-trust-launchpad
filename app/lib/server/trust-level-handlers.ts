import "server-only";
import { isAddress, type Address } from "@solana/kit";
import { NO_LIMIT } from "../trusted-sale/seal";
import type { OwnTrustLevel } from "./trust-levels";

/**
 * GET /api/me/trusted-sale/level?mint=<mint>&seal=<64 hex digits> (the route
 * file passes the real dependencies; tests pass their own): the signed-in
 * member's own trust level for their order in a token's trusted sale, as
 * their own view shows it (docs/creator-withdrawal-model.md, Presale and
 * launch; step 15). The level is hidden from everyone else until the close.
 *
 * - The member's browser reads its ticket's seal from the chain itself
 *   (app/lib/trusted-sale/ticket.ts) and asks what level is behind it.
 * - **Only the member's own order.** Bench answers only if the seal is the
 *   one of the stored level and secret for the member's own wallet:
 *   `sealOf(mint, wallet, level, secret)` (trust-levels.ts, ownTrustLevel).
 *   Any other seal (another member's, one never stored, one Bench can't
 *   open) answers the same 404, so an answer says nothing about anyone
 *   else's order.
 * - A session is required, the request must come from Bench's own pages,
 *   and each member may ask a limited number of times a minute.
 * - 200 `{ level: "none" | "<lamports>", typed: { text, unit } | null }`:
 *   "none" for an order without a limit, else the lamports it is fixed at,
 *   as a decimal string; `typed` what the member typed in the level field,
 *   or null. 404 `{ error: { code: "no_level", message } }`. Other errors
 *   answer `{ error: { code, message } }`. Every answer is `private,
 *   no-store`.
 * - Nothing about a request is logged: only a fixed line where reading
 *   failed.
 */

export type OwnTrustLevelDependencies = {
  /** Whether a read comes from Bench's own pages (`isSameOriginRead`). */
  sameOrigin(request: Request): boolean;
  /** The signed-in member, from their session; null when nobody is signed in. */
  sessionUser(): Promise<{ id: string } | null>;
  /** Whether this member may ask again now (a rate limit per member). */
  allow(memberId: string): boolean;
  /** The member's own wallet, decrypted from their row (wallets.ts); null without one. */
  memberWallet(memberId: string): Promise<Address | null>;
  /** The level under `seal` in `mint`'s sale, if it is `wallet`'s own order (trust-levels.ts). */
  ownLevel(query: {
    mint: Address;
    seal: string;
    wallet: Address;
  }): Promise<OwnTrustLevel | null>;
};

/** What the route answers for a member's own level. */
export type OwnTrustLevelPayload = {
  level: string;
  typed: OwnTrustLevel["typed"];
};

type ErrorCode =
  | "forbidden"
  | "signed_out"
  | "rate_limited"
  | "bad_request"
  | "no_level"
  | "unavailable";

/** Every answer of a member's own route, whatever it says. */
const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(status: number, code: ErrorCode, message: string) {
  return Response.json(
    { error: { code, message } },
    { status, headers: PRIVATE }
  );
}

/**
 * Whether a read (a GET) comes from Bench's own pages. A browser sends no
 * Origin with a GET from the same origin, but says where a request came from
 * in Sec-Fetch-Site: a page of another site, or another subdomain, is
 * refused. An Origin, where one is sent, must be Bench's. A client that
 * sends neither (an older browser) is let through: its session cookie is
 * SameSite=Lax, so no other site's page can send it along, and no other
 * site's page can read the answer.
 */
export function isSameOriginRead(request: Request, appOrigin: string): boolean {
  const origin = request.headers.get("origin");
  if (origin !== null) return origin === appOrigin;
  const site = request.headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}

const SEAL_HEX = /^[0-9a-fA-F]{64}$/;

/** GET /api/me/trusted-sale/level (see above). */
export async function handleOwnTrustLevel(
  request: Request,
  deps: OwnTrustLevelDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(
      403,
      "forbidden",
      "Ask for your level from Bench's own page"
    );
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    if (!deps.allow(member.id))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again in a minute."
      );
    const query = new URL(request.url).searchParams;
    const mint = query.get("mint");
    const seal = query.get("seal");
    if (!mint || !isAddress(mint) || !seal || !SEAL_HEX.test(seal))
      return errorResponse(
        400,
        "bad_request",
        "Expected ?mint=<token address>&seal=<64 hex digits>"
      );
    const wallet = await deps.memberWallet(member.id);
    const own = wallet
      ? await deps.ownLevel({ mint, seal: seal.toLowerCase(), wallet })
      : null;
    if (!own)
      return errorResponse(
        404,
        "no_level",
        "Bench holds no level of yours behind this seal"
      );
    const body: OwnTrustLevelPayload = {
      level: own.level === NO_LIMIT ? "none" : own.level.toString(),
      typed: own.typed ? { text: own.typed.text, unit: own.typed.unit } : null,
    };
    return Response.json(body, { headers: PRIVATE });
  } catch {
    console.error("[trust-level] own failed");
    return errorResponse(
      503,
      "unavailable",
      "Your level isn't available right now"
    );
  }
}
