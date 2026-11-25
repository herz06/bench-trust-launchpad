import { handlePasskeyOptions } from "@/app/lib/server/passkey-handlers";
import { passkeyRouteDependencies } from "@/app/lib/server/passkey-runtime";

export const dynamic = "force-dynamic";

/** `{ purpose, ... }`: a one-time challenge for an add, a remove, a stop or an email change (passkey-handlers.ts). */
export async function POST(request: Request) {
  return handlePasskeyOptions(request, passkeyRouteDependencies());
}
