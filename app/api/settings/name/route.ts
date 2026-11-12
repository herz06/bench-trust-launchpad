import { handleChangeDisplayName } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * `{ name }`: the signed-in member's new display name, saved at once. The
 * Bench handle stays as it was chosen at sign-up
 * (account-settings-handlers.ts).
 */
export async function POST(request: Request) {
  return handleChangeDisplayName(request, accountSettingsDependencies());
}
