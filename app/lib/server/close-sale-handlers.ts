import "server-only";
import { z } from "zod";
import {
  ALL_CLOSES_PAUSED_CODE,
  ALL_CLOSES_PAUSED_TEXT,
} from "../close-sale/paused";
import {
  CloseSaleError,
  prepareCloseSale,
  relayCloseSale,
  type CloseSaleDependencies,
  type CloseSaleMember,
} from "./close-sale-relay";
import { readJsonBody } from "./read-body";

/**
 * POST /api/close-sale/prepare and POST /api/close-sale/relay (the route
 * files pass the real dependencies; tests pass their own).
 *
 * - The member is the signed-in one (Bench's session) and must be a network
 *   member: Bench pays these transactions, and only network members have a
 *   token to close. Same-origin requests only.
 * - The member must have finished signing up and accepted Bench's terms as
 *   they stand now (`not_set_up` otherwise): the server asks for both steps
 *   of the sign-up before a close, not only the pages (decided 2026-11-12,
 *   docs/docs-index.md, step 9, part 4, Known limits). Asked before prepare
 *   and before the relay.
 * - The session, the route's limit per member (close-sale-runtime.ts), the
 *   network and the sign-up come before the body, which is read with a cap
 *   (read-body.ts; the second review's H-14). Every request counts, the
 *   relay's "close pending" answers too: each of them is a request read.
 * - While Bench has paused closing for everyone (`closesPaused`; the
 *   server's CLOSES_PAUSED, close-sale/paused.ts), both routes refuse with
 *   `all_closes_paused` (503) right after the member's limit: no close is
 *   prepared, and none is signed or sent, one prepared before the pause
 *   among them. A close that landed before the pause is launched by the
 *   settle job, as any close whose relay didn't finish.
 * - prepare: `{}`. The sale is the member's own, so the request names
 *   nothing. Answers `{ transaction }`, the unsigned v1 transaction for the
 *   member to sign with their Turnkey wallet.
 * - relay: `{ transaction }`, signed by the member. Answers 200
 *   `{ status: "closed", signature?, launch }` once the sale is closed
 *   (`launch` says what the launch that follows came to), or 202
 *   `{ status: "pending", signature? }` where what became of the close isn't
 *   known yet (the RPC stopped answering before the close was seen to land,
 *   or one look said its blockhash ran out and the next didn't): it may
 *   still land until its blockhash runs out, and the same request, asked
 *   again, says what became of it.
 *
 * Errors answer `{ error: { code, message, logs? } }`. Logs carry codes only,
 * never a member, a wallet or a token.
 */

export type CloseSaleHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<{
    id: string;
    xUserId: string;
    /** Set when the member finished signing up. */
    onboardedAt: Date | null;
  } | null>;
  isNetworkMember(member: { xUserId: string }): Promise<boolean>;
  /** Whether the member accepted Bench's terms as they stand now (onboarding.ts: hasAcceptedTerms with TERMS_VERSION). */
  acceptedTerms(memberId: string): Promise<boolean>;
  /** The route's limit per member (close-sale-runtime.ts), asked before the body. Asking counts. */
  allow(memberId: string): boolean;
  /** Whether Bench has paused closing for everyone (env.ts: CLOSES_PAUSED). */
  closesPaused(): boolean;
  /** prepare's or relay's dependencies; a limit among them isn't asked again. */
  dependencies(): Promise<CloseSaleDependencies>;
};

/** Nothing: a member can only close their own sale. */
const prepareSchema = z.strictObject({});

const relaySchema = z.object({
  transaction: z.string().min(1).max(4096),
  /**
   * The close's last valid block height, as prepare answered it with the
   * close (close-sale-relay.ts: the close has run out once the chain is past
   * it; the second review's H-17). A whole number, as a string.
   */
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
    { status }
  );
}

async function handle(
  request: Request,
  deps: CloseSaleHandlerDependencies,
  what: "prepare" | "relay",
  run: (
    member: CloseSaleMember,
    body: unknown,
    dependencies: CloseSaleDependencies
  ) => Promise<Response>
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(
      403,
      "forbidden",
      "Send close requests from Bench's own page"
    );
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    if (!deps.allow(member.id)) {
      console.error(`[close-sale] ${what} refused: rate_limited`);
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests; try again in a few minutes"
      );
    }
    if (deps.closesPaused()) {
      console.error(`[close-sale] ${what} refused: ${ALL_CLOSES_PAUSED_CODE}`);
      return errorResponse(503, ALL_CLOSES_PAUSED_CODE, ALL_CLOSES_PAUSED_TEXT);
    }
    if (!(await deps.isNetworkMember(member)))
      return errorResponse(
        403,
        "not_in_network",
        "Only network members have a token: you need an invitation first"
      );
    if (member.onboardedAt === null || !(await deps.acceptedTerms(member.id)))
      return errorResponse(
        403,
        "not_set_up",
        "Finish signing up first: accept the terms and confirm your email address"
      );
    const body = await readJsonBody(request);
    if (body.tooLarge)
      return errorResponse(
        413,
        "too_large",
        "That request is too large for Bench to take"
      );
    let dependencies: CloseSaleDependencies;
    try {
      dependencies = await deps.dependencies();
    } catch {
      console.error(`[close-sale] ${what} unavailable`);
      return errorResponse(
        503,
        "unavailable",
        "Closing a Trusted Sale isn't available right now"
      );
    }
    // The member's limit was asked above, once.
    return await run({ id: member.id }, body.value ?? null, {
      ...dependencies,
      allow: undefined,
    });
  } catch (error) {
    if (error instanceof CloseSaleError) {
      console.error(`[close-sale] ${what} refused: ${error.code}`);
      return errorResponse(error.status, error.code, error.message, error.logs);
    }
    console.error(`[close-sale] ${what} failed`);
    return errorResponse(502, "send_failed", `The ${what} failed`);
  }
}

/** POST /api/close-sale/prepare (see above). */
export function handleCloseSalePrepare(
  request: Request,
  deps: CloseSaleHandlerDependencies
): Promise<Response> {
  return handle(
    request,
    deps,
    "prepare",
    async (member, body, dependencies) => {
      if (!prepareSchema.safeParse(body).success)
        return errorResponse(400, "bad_request", "Expected {}");
      const result = await prepareCloseSale(member, dependencies);
      return Response.json({
        transaction: result.transaction,
        lastValidBlockHeight: result.lastValidBlockHeight.toString(),
      });
    }
  );
}

/** POST /api/close-sale/relay (see above). */
export function handleCloseSaleRelay(
  request: Request,
  deps: CloseSaleHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "relay", async (member, body, dependencies) => {
    const parsed = relaySchema.safeParse(body);
    if (!parsed.success)
      return errorResponse(
        400,
        "bad_request",
        "Expected { transaction, lastValidBlockHeight }"
      );
    const result = await relayCloseSale(
      member,
      parsed.data.transaction,
      dependencies,
      BigInt(parsed.data.lastValidBlockHeight)
    );
    if (result.status === "pending")
      return Response.json(
        {
          status: "pending",
          ...(result.signature ? { signature: result.signature } : {}),
        },
        { status: 202 }
      );
    // The close stands either way; the settle job launches what is still closed.
    if (result.launch === "failed")
      console.error("[close-sale] relay closed, launch failed");
    return Response.json({
      status: "closed",
      ...(result.signature ? { signature: result.signature } : {}),
      launch: result.launch,
    });
  });
}
