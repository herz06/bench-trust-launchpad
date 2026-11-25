import { handleStopFromSettings } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ approval }`: stops a waiting replacement from Settings (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleStopFromSettings(request, passkeyRouteDependencies());
}
