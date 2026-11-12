import { after } from "next/server";
import { handleAccept } from "@/app/lib/server/connections-handlers";
import { connectionsDependencies } from "@/app/lib/server/connections-runtime";

export const dynamic = "force-dynamic";

/**
 * `{ requestId }`: accepts an invite to the signed-in member. The two are
 * connected for good, and whichever of them has no token yet gets it
 * opened once the answer is out (connections-handlers.ts).
 */
export async function POST(request: Request) {
  return handleAccept(request, connectionsDependencies(after));
}
