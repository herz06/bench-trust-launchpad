import { handleConfirmEmailOnFile } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * `{}`: a code to the signed-in member's address on file that Bench never
 * proved, to confirm it as it is (since 2026-11-30;
 * account-settings-handlers.ts).
 */
export async function POST(request: Request) {
  return handleConfirmEmailOnFile(request, accountSettingsDependencies());
}
