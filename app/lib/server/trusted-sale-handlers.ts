import "server-only";
import { z } from "zod";
import { fromHex, NO_LIMIT } from "../trusted-sale/seal";
import { readJsonBody } from "./read-body";
import { TYPED_TEXT_MAX } from "./trust-level-crypto";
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
 * - The session and the route's limit per member (rate-limit.ts:
 *   allowTrustedSaleApproval for prepare, allowTrustedSaleRelay for the
 *   relay) come before the body, which is read with a cap (read-body.ts; the
 *   second review's H-14). Every request counts, a refused one too.
 * - prepare: `{ action: "deposit", mint, lamports, level, secret, typed }` or
 *   `{ action: "withdraw", mint }`; answers `{ transaction }`, the unsigned v1
 *   transaction for the member to sign with their Turnkey wallet. A deposit's
 *   `lamports` is a decimal string, "0" for a new level of an order that
 *   holds SOL; `level` is "none" (no limit) or lamports as a decimal string;
 *   `secret` the 32 bytes the browser sealed the level with, as 64 lower-case
 *   hex digits; `typed` what the member typed in the level field,
 *   `{ text, unit: "usd" | "sol" }`, or null.
 * - relay: `{ transaction }`, signed by the member; answers `{ signature }`
 *   once it is confirmed.
 *
 * Errors answer `{ error: { code, message, logs? } }`. Logs carry codes only,
 * never a member with a wallet or a token.
 */

export type TrustedSaleHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  sessionUser(): Promise<DepositRequester | null>;
  /** The route's limit per member (rate-limit.ts), asked before the body. Asking counts. */
  allow(memberId: string): boolean;
  /** prepare's or relay's dependencies; a limit among them isn't asked again (the level changes' own is). */
  dependencies(): Promise<TrustedSaleDependencies>;
};

/** A u64 of lamports as a decimal string: 0, or digits without a leading zero. */
const u64Schema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,19})$/)
  .transform((value) => BigInt(value))
  .refine((value) => value <= NO_LIMIT);

/** An order's trust level: "none" for no limit, else lamports (trusted-sale-access.ts holds the minimum). */
const levelSchema = z.union([
  z.literal("none").transform(() => NO_LIMIT),
  u64Schema,
]);

/** The order's secret: 32 bytes as 64 lower-case hex digits. */
const secretSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .transform((value) => fromHex(value, 32));

/** What the member typed in the level field; trust-level-crypto.ts holds what it may be. */
const typedSchema = z
  .object({
    text: z.string().max(TYPED_TEXT_MAX),
    unit: z.enum(["usd", "sol"]),
  })
  .nullish()
  .transform((value) => value ?? null);

const prepareSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("deposit"),
    mint: z.string().min(32).max(44),
    lamports: u64Schema,
    level: levelSchema,
    secret: secretSchema,
    typed: typedSchema,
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
      "Send Trusted Sale requests from Bench's own page"
    );
  try {
    const member = await deps.sessionUser();
    if (!member) return errorResponse(401, "signed_out", "Sign in first");
    if (!deps.allow(member.id)) {
      console.error(`[trusted-sale] ${what} refused: rate_limited`);
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests; try again in a few minutes"
      );
    }
    const body = await readJsonBody(request);
    if (body.tooLarge)
      return errorResponse(
        413,
        "too_large",
        "That request is too large for Bench to take"
      );
    let dependencies: TrustedSaleDependencies;
    try {
      dependencies = await deps.dependencies();
    } catch {
      console.error(`[trusted-sale] ${what} unavailable`);
      return errorResponse(
        503,
        "unavailable",
        "Trusted Sale deposits aren't available right now"
      );
    }
    // The member's limit was asked above, once.
    return await run(member, body.value ?? null, {
      ...dependencies,
      allow: undefined,
    });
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
          'Expected { action: "deposit", mint, lamports, level, secret, typed } or { action: "withdraw", mint }'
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
