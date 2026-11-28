import { handleUndoEmailChange } from "@/app/lib/server/account-settings-handlers";
import { accountSettingsDependencies } from "@/app/lib/server/account-settings-runtime";

export const dynamic = "force-dynamic";

/**
 * `{ member, token }`: changes a confirmed change of address back, with the
 * link mailed to the address it replaced (account-settings-handlers.ts). No
 * session: the link is what counts.
 */
export async function POST(request: Request) {
  return handleUndoEmailChange(request, accountSettingsDependencies());
}
