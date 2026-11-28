import "server-only";
import { z } from "zod";
import { PullError, relayPull, type PullRelayDependencies } from "./pull-relay";
import { readJsonBody } from "./read-body";

/**
 * POST /api/pull/relay (the route file passes the real dependencies; tests
 * pass their own).
 *
 * - The member is the signed-in one (Bench's session) and must be a network
 *   member: only network members have a token. Same-origin requests only.
 * - The session, the member's limit (5 per 10 minutes, pull-runtime.ts:
 *   allowPullRelay) and then the network come before the body, which is
 *   read with a cap (read-body.ts; the second review's H-14).
 * - The body is `{ transaction, lastValidBlockHeight }`: the pull, built and
 *   approved with the passkey in the member's browser and signed with their
 *   wallet, and its blockhash's last valid block height as the browser read
 *   it (a whole number, as a string; pull-submitter.ts decides by it that the
 *   pull can't land any more).
 * - Answers 200 with what became of it:
 *   `{ status: "landed", signature }`;
 *   `{ status: "failed", signature }` if it landed and the program refused it;
 *   `{ status: "expired" }` if its blockhash ran out before any block took it;
 *   `{ status: "unknown", signature }` if Bench couldn't read the chain in
 *   the end, or a send's answer was lost (the token's page shows whether it
 *   landed).
 * - Errors answer `{ error: { code, message, logs? } }`: refused before
 *   anything was handed over, or `not_sent`, nothing handed to anyone.
 *
 * **Nothing is logged here**, unlike in every other handler: not a refusal's
 * code, not a failure. Until a pull has landed, nothing at Bench may show
 * that one is being tried (docs/creator-withdrawal-model.md, Pull without
 * warning 3), and a line in a log is exactly that.
 */

export type PullHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<{ id: string; xUserId: string } | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** The route's limit per member (pull-runtime.ts: allowPullRelay), asked before the body. Asking counts. */
  allow(memberId: string): boolean;
  /** The relay's dependencies; a limit among them isn't asked again. */
  dependencies(): Promise<PullRelayDependencies>;
};

const relaySchema = z.object({
  transaction: z.string().min(1).max(8192),
  lastValidBlockHeight: z.string().regex(/^[0-9]{1,20}$/),
});

function errorResponse(
  status: number,
  code: string,
  message: string,
  logs?: readonly string[]
) {
  return Response.json(
    { error: { code, message, ...(logs ? { logs } : {}) } },
    { status, headers: { "cache-control": "no-store" } }
  );
}

export async function handlePullRelay(
  request: Request,
  deps: PullHandlerDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(403, "forbidden", "Send a pull from Bench's own page");
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    if (!deps.allow(member.id))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests; try again in a few minutes"
      );
    if (!(await deps.isNetworkMember(member)))
      return errorResponse(
        403,
        "not_in_network",
        "Only network members have a token: you need an invitation first"
      );
    const body = await readJsonBody(request);
    if (body.tooLarge)
      return errorResponse(
        413,
        "too_large",
        "That request is too large for Bench to take"
      );
    const parsed = relaySchema.safeParse(body.value);
    if (!parsed.success)
      return errorResponse(
        400,
        "bad_request",
        "Expected { transaction, lastValidBlockHeight }"
      );
    let dependencies: PullRelayDependencies;
    try {
      dependencies = await deps.dependencies();
    } catch {
      return errorResponse(
        503,
        "unavailable",
        "Pulling isn't available right now"
      );
    }
    const result = await relayPull(
      {
        memberId: member.id,
        transaction: parsed.data.transaction,
        lastValidBlockHeight: BigInt(parsed.data.lastValidBlockHeight),
      },
      // The member's limit was asked above, once.
      { ...dependencies, allow: undefined }
    );
    return Response.json(result, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof PullError)
      return errorResponse(error.status, error.code, error.message, error.logs);
    return errorResponse(502, "send_failed", "The pull couldn't be relayed");
  }
}
