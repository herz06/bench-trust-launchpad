import { handleSignInX } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/**
 * Completes "Sign in with X" up to the passkey: the member is found or
 * signed up, and the answer is the passkey's step, with its cookie. No
 * session opens here: only a checked passkey opens one (passkey-handlers.ts).
 */
export async function POST(request: Request) {
  return handleSignInX(request, passkeyRouteDependencies());
}
