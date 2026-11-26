import { handleOwnTrustLevel } from "@/app/lib/server/trust-level-handlers";
import { ownTrustLevelDependencies } from "@/app/lib/server/trust-level-runtime";

export const dynamic = "force-dynamic";

/**
 * The signed-in member's own trust level behind a seal of theirs, for their
 * own browser, and never cached (trust-level-handlers.ts).
 */
export async function GET(request: Request) {
  return handleOwnTrustLevel(request, ownTrustLevelDependencies);
}
