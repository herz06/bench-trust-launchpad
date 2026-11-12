import { handleStartEmailChange } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * `{ email }`: the signed-in member asks for a new email address. A
 * six-digit code is mailed to it, and the address they have stays theirs
 * until the new one is confirmed (account-settings-handlers.ts).
 */
export async function POST(request: Request) {
  return handleStartEmailChange(request, accountSettingsDependencies());
}
