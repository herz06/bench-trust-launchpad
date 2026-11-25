import { handleStopOptions } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{}`: a challenge for the signed-out stop page (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleStopOptions(request, passkeyRouteDependencies());
}
