import { handlePendingStep } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** The sign-in step after X again, from its cookie: for a page that was reloaded (passkey-handlers.ts). */
export async function GET(request: Request) {
  return handlePendingStep(request, passkeyRouteDependencies());
}
