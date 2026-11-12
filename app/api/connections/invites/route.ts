import { after } from "next/server";
import { handleInvite } from "@/app/lib/server/connections-handlers";
import { connectionsDependencies } from "@/app/lib/server/connections-runtime";

export const dynamic = "force-dynamic";

/**
 * `{ handle }`: invites the X account that holds the handle now. Which
 * account that is comes from the server's own lookup, never from the
 * request. An invite is permanent. If the invited account is a member with
 * a confirmed email, a mail tells them once the answer is out
 * (connections-handlers.ts).
 */
export async function POST(request: Request) {
  return handleInvite(request, connectionsDependencies(after));
}
