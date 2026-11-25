import { handleAddPasskey } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ attestation, approval }`: a new passkey, approved by a usable one (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleAddPasskey(request, passkeyRouteDependencies());
}
