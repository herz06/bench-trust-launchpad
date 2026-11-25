import "server-only";
import { readMe, type MeDependencies } from "./me";

/**
 * The sign-out and me routes' logic (app/api/auth/logout and me pass the real
 * dependencies; tests pass their own). Signing in is passkey-handlers.ts's:
 * X, then the passkey, then the session. Logs carry error kinds only, never
 * who signed in or which wallet.
 */

function errorResponse(code: string, message: string, status: number) {
  return Response.json({ error: { code, message } }, { status });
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
 * GET /api/me: the signed-in member, for their own browser only: who they
 * are on Bench and their own wallet (docs/connections-and-approvals.md,
 * Opening tokens safely, Hidden wallets rule 2). The answer is the one the
 * site's layout renders the page with (me.ts). Never cached.
 */
export async function handleMe(deps: MeDependencies): Promise<Response> {
  const headers = { "cache-control": "private, no-store" };
  const me = await readMe(deps);
  if (!me)
    return Response.json(
      { error: { code: "signed_out", message: "Not signed in" } },
      { status: 401, headers }
    );
  return Response.json(me, { headers });
}
