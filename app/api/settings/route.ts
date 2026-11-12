import { handleAccountSettings } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * The signed-in member's own settings: their Bench handle, display name and
 * email address, and a new address that is still waiting for its code. For
 * their own browser, and never cached (account-settings-handlers.ts).
 */
export async function GET(request: Request) {
  return handleAccountSettings(request, accountSettingsDependencies());
}
