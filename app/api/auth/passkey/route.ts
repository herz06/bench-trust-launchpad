import { handleSignInPasskey } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ assertion, publicKey }`: the member's passkey answers the sign-in step; Bench's and Turnkey's sessions open (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleSignInPasskey(request, passkeyRouteDependencies());
}
