import { handleRecoveryCode } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{}`: a code to the confirmed email, for a member who lost every passkey (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handleRecoveryCode(request, passkeyRouteDependencies());
}
