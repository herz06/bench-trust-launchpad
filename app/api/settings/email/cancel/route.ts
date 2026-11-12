import { handleCancelEmailChange } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * `{}`: the signed-in member drops a change of their email address that is
 * still waiting for its code. The address they have stays theirs
 * (account-settings-handlers.ts).
 */
export async function POST(request: Request) {
  return handleCancelEmailChange(request, accountSettingsDependencies());
}
