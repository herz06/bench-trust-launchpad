import { serverEnv } from "@/app/lib/server/env";

// Read from the environment on every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * What the browser needs to sign in with X and talk to Turnkey. Public values
 * only: the API URL, Bench's parent organization id, the X app's client ID,
 * where X sends the member back, and Cloudflare Turnstile's site key for the
 * sign-in page's bot check (null where the server checks none: a dev build
 * with dev mocks, or a development server without the settings;
 * passkey-runtime.ts: botCheckOf). No API key, no credential id, no secret.
 */
export async function GET() {
  if (!serverEnv.SIGN_IN_CONFIGURED)
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "Sign-in with X isn't configured on this server",
        },
      },
      { status: 503 }
    );
  return Response.json({
    turnkeyApiUrl: serverEnv.TURNKEY_API_URL,
    organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
    xClientId: serverEnv.TURNKEY_X_CLIENT_ID,
    xAuthorizeUrl: serverEnv.X_AUTHORIZE_URL,
    redirectUri: serverEnv.X_REDIRECT_URI,
    turnstileSiteKey: serverEnv.DEV_MOCKS
      ? null
      : serverEnv.TURNSTILE_SITE_KEY || null,
  });
}
