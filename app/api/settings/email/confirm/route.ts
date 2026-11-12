import { handleConfirmEmailChange } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * `{ code }`: the signed-in member confirms their new email address with
 * the code from the mail. The address it replaces is told that the account's
 * address was changed (account-settings-handlers.ts).
 */
export async function POST(request: Request) {
  return handleConfirmEmailChange(request, accountSettingsDependencies());
}
