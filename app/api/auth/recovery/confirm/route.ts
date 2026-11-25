import { handleRecoveryConfirm } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ code }`: the code from the mail; answers the new passkey's options (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleRecoveryConfirm(request, passkeyRouteDependencies());
}
