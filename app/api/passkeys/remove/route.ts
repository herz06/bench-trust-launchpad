import { handleRemovePasskey } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ passkeyId, approval }`: removes a passkey, never the last; the member's other sessions end (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleRemovePasskey(request, passkeyRouteDependencies());
}
