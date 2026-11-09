import "server-only";
import { z } from "zod";
import type { DepositRequester } from "./trusted-sale-access";
import {
  prepareTrustedSaleTransaction,
  relayTrustedSaleTransaction,
  TrustedSaleError,
  type PrepareRequest,
  type TrustedSaleDependencies,
} from "./trusted-sale-relay";

/**
 * POST /api/trusted-sale/prepare and POST /api/trusted-sale/relay (the route
 * files pass the real dependencies; tests pass their own).
 *
 * - The member is the signed-in one (Bench's session). Same-origin requests
 *   only.
 * - prepare: `{ action: "deposit", mint, lamports }` (lamports as a decimal
 *   string) or `{ action: "withdraw", mint }`; answers `{ transaction }`, the
 *   unsigned v1 transaction for the member to sign with their Turnkey wallet.
 * - relay: `{ transaction }`, signed by the member; answers `{ signature }`
 *   once it is confirmed.
 *
 * Errors answer `{ error: { code, message, logs? } }`. Logs carry codes only,
 * never a member with a wallet or a token.
 */

export type TrustedSaleHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<DepositRequester | null>;
  /** prepare's or relay's dependencies (their rate limit included). */
  dependencies(): Promise<TrustedSaleDependencies>;
};

/** A lamport amount: a positive integer, as a decimal string, within u64. */
const lamportsSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,19}$/)
  .transform((value) => BigInt(value))
  .refine((value) => value <= 2n ** 64n - 1n);

const prepareSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("deposit"),
    mint: z.string().min(32).max(44),
    lamports: lamportsSchema,
  }),
  z.object({
    action: z.literal("withdraw"),
    mint: z.string().min(32).max(44),
  }),
]);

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
  deps: TrustedSaleHandlerDependencies,
  what: "prepare" | "relay",
  run: (
    member: DepositRequester | null,
    body: unknown,
    dependencies: TrustedSaleDependencies
  ) => Promise<Response>
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse(
      403,
      "forbidden",
      "Send trusted-sale requests from Bench's own page"
    );
  const body = await request.json().catch(() => null);
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    let dependencies: TrustedSaleDependencies;
    try {
      dependencies = await deps.dependencies();
    } catch {
      console.error(`[trusted-sale] ${what} unavailable`);
      return errorResponse(
        503,
        "unavailable",
        "Trusted-sale deposits aren't available right now"
      );
    }
    return await run(member, body, dependencies);
  } catch (error) {
    if (error instanceof TrustedSaleError) {
      console.error(`[trusted-sale] ${what} refused: ${error.code}`);
      return errorResponse(error.status, error.code, error.message, error.logs);
    }
    console.error(`[trusted-sale] ${what} failed`);
    return errorResponse(502, "send_failed", `The ${what} failed`);
  }
}

/** POST /api/trusted-sale/prepare (see above). */
export function handlePrepareRequest(
  request: Request,
  deps: TrustedSaleHandlerDependencies
): Promise<Response> {
  return handle(
    request,
    deps,
    "prepare",
    async (member, body, dependencies) => {
      const parsed = prepareSchema.safeParse(body);
      if (!parsed.success)
        return errorResponse(
          400,
          "bad_request",
          'Expected { action: "deposit", mint, lamports } or { action: "withdraw", mint }'
        );
      const result = await prepareTrustedSaleTransaction(
        member,
        parsed.data as PrepareRequest,
        dependencies
      );
      return Response.json({ transaction: result.transaction });
    }
  );
}

/** POST /api/trusted-sale/relay (see above). */
export function handleRelayRequest(
  request: Request,
  deps: TrustedSaleHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "relay", async (member, body, dependencies) => {
    const parsed = relaySchema.safeParse(body);
    if (!parsed.success)
      return errorResponse(400, "bad_request", "Expected { transaction }");
    const result = await relayTrustedSaleTransaction(
      member,
      parsed.data.transaction,
      dependencies
    );
    return Response.json({
      action: result.action,
      signature: result.signature,
    });
  });
}
