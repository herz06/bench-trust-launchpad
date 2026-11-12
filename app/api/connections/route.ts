import { after } from "next/server";
import { handleConnectionsOverview } from "@/app/lib/server/connections-handlers";
import { connectionsDependencies } from "@/app/lib/server/connections-runtime";

// A member's own lists, read for every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * The signed-in member's invites and connections, the newest first:
 * `?received=&sent=&connected=` ask for more rows of a list. For network
 * members who have finished signing up; the server checks both on every
 * request (connections-handlers.ts). `private, no-store`.
 */
export async function GET(request: Request) {
  return handleConnectionsOverview(request, connectionsDependencies(after));
}
