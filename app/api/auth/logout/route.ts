import { handleLogout } from "@/app/lib/server/auth-handlers";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { destroySession } from "@/app/lib/server/session";

export const dynamic = "force-dynamic";

/** Ends the Bench session (auth-handlers.ts). The browser also clears its Turnkey session. */
export async function POST(request: Request) {
  return handleLogout(request, { sameOrigin: isSameOrigin, destroySession });
}
