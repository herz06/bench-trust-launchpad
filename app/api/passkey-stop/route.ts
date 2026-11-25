import { handleStop } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ assertion }`: any usable passkey of the member stops a waiting replacement, signed out (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleStop(request, passkeyRouteDependencies());
}
