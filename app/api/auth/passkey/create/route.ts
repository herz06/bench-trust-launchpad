import { handleSignInCreate } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ attestation, publicKey }`: a member who never had a passkey makes their first; the sessions open (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleSignInCreate(request, passkeyRouteDependencies());
}
