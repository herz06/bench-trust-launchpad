import { handleMyTokenHolders } from "@/app/lib/server/my-token-handlers";
import { myTokenHoldersDependencies } from "@/app/lib/server/my-token-runtime";

export const dynamic = "force-dynamic";

/**
 * The holders of the signed-in member's own live token: the largest first,
 * 100 at the most, each a token number or a wallet, never a name, with how
 * they came by it. For their own browser, and never cached
 * (my-token-handlers.ts).
 */
export async function GET() {
  return handleMyTokenHolders(myTokenHoldersDependencies());
}
