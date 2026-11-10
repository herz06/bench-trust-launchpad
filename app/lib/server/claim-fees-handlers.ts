import "server-only";
import { z } from "zod";
import {
  ClaimFeesError,
  prepareClaimFees,
  relayClaimFees,
  type ClaimFeesDependencies,
  type ClaimFeesMember,
} from "./claim-fees-relay";

/**
 * POST /api/claim-fees/prepare and POST /api/claim-fees/relay (the route
 * files pass the real dependencies; tests pass their own).
 *
 * - The member is the signed-in one (Bench's session) and must be a network
 *   member: Bench pays these transactions, and only network members have a
 *   token whose fees they could claim. Same-origin requests only.
 * - prepare: `{}`. The fees are the member's own token's, so the request
 *   names nothing. Answers `{ transaction, payout: { owner, bench } }`: the
 *   unsigned v1 transaction for the member to sign with their Turnkey wallet,
 *   and what it would pay, in lamports as decimal strings (`owner` into the
 *   member's wallet, `bench` Bench's half of the fees it takes out).
 * - relay: `{ transaction }`, signed by the member. Answers
 *   `{ status: "claimed", signature }` once the claim is confirmed.
 *
 * Errors answer `{ error: { code, message, logs? } }`. Logs carry codes only,
 * never a member, a wallet or a token.
 */

export type ClaimFeesHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<{ id: string; xUserId: string } | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** prepare's or relay's dependencies (their rate limit included). */
  dependencies(): Promise<ClaimFeesDependencies>;
};

/** Nothing: a member can only claim their own token's fees. */
const prepareSchema = z.strictObject({});

const relaySchema = z.object({
  transaction: z.string().min(1).max(4096),
});

function errorResponse(
  status: number,
  code: string,
  message: string,
  logs?: readonly string[]
) {
  return Response.json(
    { error: { code, message, ...(logs ? { logs } : {}) } },
    { status }
  );
}

async function handle(
  request: Request,
  deps: ClaimFeesHandlerDependencies,
  what: "prepare" | "relay",
  run: (
    member: ClaimFeesMember,
    body: unknown,
    dependencies: ClaimFeesDependencies
  ) => Promise<Response>
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(
      403,
      "forbidden",
      "Send claim requests from Bench's own page"
    );
  const body = await request.json().catch(() => null);
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    if (!(await deps.isNetworkMember(member)))
      return errorResponse(
        403,
        "not_in_network",
        "Only network members have a token: you need an invitation first"
      );
    let dependencies: ClaimFeesDependencies;
    try {
      dependencies = await deps.dependencies();
    } catch {
      console.error(`[claim-fees] ${what} unavailable`);
      return errorResponse(
        503,
        "unavailable",
        "Claiming fees isn't available right now"
      );
    }
    return await run({ id: member.id }, body, dependencies);
  } catch (error) {
    if (error instanceof ClaimFeesError) {
      console.error(`[claim-fees] ${what} refused: ${error.code}`);
      return errorResponse(error.status, error.code, error.message, error.logs);
    }
    console.error(`[claim-fees] ${what} failed`);
    return errorResponse(502, "send_failed", `The ${what} failed`);
  }
}

/** POST /api/claim-fees/prepare (see above). */
export function handleClaimFeesPrepare(
  request: Request,
  deps: ClaimFeesHandlerDependencies
): Promise<Response> {
  return handle(
    request,
    deps,
    "prepare",
    async (member, body, dependencies) => {
      if (!prepareSchema.safeParse(body).success)
        return errorResponse(400, "bad_request", "Expected {}");
      const result = await prepareClaimFees(member, dependencies);
      return Response.json({
        transaction: result.transaction,
        payout: { owner: result.payout.owner, bench: result.payout.bench },
      });
    }
  );
}

/** POST /api/claim-fees/relay (see above). */
export function handleClaimFeesRelay(
  request: Request,
  deps: ClaimFeesHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "relay", async (member, body, dependencies) => {
    const parsed = relaySchema.safeParse(body);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Expected { transaction }");
    const result = await relayClaimFees(
      member,
      parsed.data.transaction,
      dependencies
    );
    return Response.json({ status: "claimed", signature: result.signature });
  });
}
