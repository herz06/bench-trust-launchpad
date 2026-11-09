import { handleMe } from "@/app/lib/server/auth-handlers";
import { getSessionUser } from "@/app/lib/server/session";
import { memberWallet } from "@/app/lib/server/wallets";

export const dynamic = "force-dynamic";

/** The signed-in member and their own wallet, for their own browser (auth-handlers.ts). */
export async function GET() {
  return handleMe({
    sessionUser: getSessionUser,
    memberWallet: (userId) => memberWallet(userId),
  });
}
