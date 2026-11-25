import { handleRecoveryPasskey } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ attestation }`: the new passkey of a lost-passkey request, which works 7 days later. No session (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleRecoveryPasskey(request, passkeyRouteDependencies());
}
