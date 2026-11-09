import "server-only";
import { z } from "zod";
import { WalletMismatchError } from "./turnkey-wallet";
import { codeVerifierSchema, sessionPublicKeySchema } from "./x-oauth";

/**
 * The sign-in routes' logic (app/api/auth/x, logout and me pass the real
 * dependencies; tests pass their own). Logs carry error kinds only, never who
 * signed in or which wallet.
 */

function errorResponse(code: string, message: string, status: number) {
  return Response.json({ error: { code, message } }, { status });
}

const signInSchema = z.object({
  code: z.string().min(1).max(2048),
  codeVerifier: codeVerifierSchema,
  publicKey: sessionPublicKeySchema,
});
export type SignInInput = z.infer<typeof signInSchema>;

export type SignInDependencies = {
  sameOrigin(request: Request): boolean;
  configured: boolean;
  signIn(
    input: SignInInput
  ): Promise<{ userId: string; sessionJwt: string; expiresAt: Date }>;
  createSession(userId: string, expiresAt: Date): Promise<void>;
};

/**
 * POST /api/auth/x: completes "Sign in with X". The browser ran the X
 * authorization itself and sends the code, its PKCE verifier and its new
 * Turnkey session key. On success the member has a Bench session (cookie) and
 * the browser gets Turnkey's session token to store; both end together.
 */
export async function handleXSignIn(
  request: Request,
  deps: SignInDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse("forbidden", "Sign in from Bench's own page", 403);
  if (!deps.configured)
    return errorResponse(
      "not_configured",
      "Sign-in with X isn't configured on this server",
      503
    );
  const parsed = signInSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return errorResponse(
      "bad_request",
      "Expected { code, codeVerifier, publicKey }",
      400
    );
  try {
    const result = await deps.signIn(parsed.data);
    await deps.createSession(result.userId, result.expiresAt);
    return Response.json({
      sessionJwt: result.sessionJwt,
      expiresAt: result.expiresAt.toISOString(),
    });
  } catch (error) {
    if (error instanceof WalletMismatchError) {
      console.error("[auth] sign-in refused: wallet mismatch");
      return errorResponse(
        "wallet_mismatch",
        "Your wallet couldn't be confirmed. Please contact Bench.",
        409
      );
    }
    console.error(
      "[auth] sign-in failed",
      error instanceof Error ? error.name : "unknown error"
    );
    return errorResponse("sign_in_failed", "X sign-in failed", 400);
  }
}

/** POST /api/auth/logout: ends the Bench session (phase 1's logout). */
export async function handleLogout(
  request: Request,
  deps: {
    sameOrigin(request: Request): boolean;
    destroySession(): Promise<void>;
  }
): Promise<Response> {
  if (!deps.sameOrigin(request))
    return errorResponse("forbidden", "Sign out from Bench's own page", 403);
  await deps.destroySession();
  return Response.json({ signedOut: true });
}

/**
 * GET /api/me: the signed-in member, for their own browser only: handle and
 * their own wallet (docs/connections-and-approvals.md, Opening tokens safely,
 * Hidden wallets rule 2). Never cached.
 */
export async function handleMe(deps: {
  sessionUser(): Promise<{
    id: string;
    xHandle: string;
    benchHandle: string | null;
  } | null>;
  memberWallet(userId: string): Promise<string | null>;
}): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const user = await deps.sessionUser();
  if (!user)
    return Response.json(
      { error: { code: "signed_out", message: "Not signed in" } },
      { status: 401, headers }
    );
  return Response.json(
    {
      handle: user.benchHandle ?? user.xHandle,
      wallet: await deps.memberWallet(user.id),
    },
    { headers }
  );
}
