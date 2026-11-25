import { handlePasskeyList } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** The signed-in member's passkeys, for Settings (passkey-handlers.ts). */
export async function GET() {
  return handlePasskeyList(passkeyRouteDependencies());
}
