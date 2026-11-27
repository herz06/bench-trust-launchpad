import { after } from "next/server";
import { handleAnnounceClosingSoon } from "@/app/lib/server/closing-soon-handlers";
import { closingSoonDependencies } from "@/app/lib/server/closing-soon-runtime";

export const dynamic = "force-dynamic";

/**
 * The mails go out after the answer, 100 to a request (mailer.ts:
 * sendEach): a minute covers thousands of connections. What a host allows
 * is settled with the hosting at go-live, as for the close's relay.
 */
export const maxDuration = 60;

/**
 * `{}`: the signed-in owner tells their connections that they mean to
 * close their trusted sale soon, while it is open. Each connection with a
 * confirmed address is mailed once the answer is out, and sees a green
 * circle around the owner's picture for 3 days. Once per 3 days, and
 * nothing on-chain (closing-soon-handlers.ts).
 */
export async function POST(request: Request) {
  return handleAnnounceClosingSoon(request, closingSoonDependencies(after));
}
