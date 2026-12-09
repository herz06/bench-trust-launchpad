import { after } from "next/server";
import { handleConnectionsSearch } from "@/app/lib/server/connections-handlers";
import { connectionsDependencies } from "@/app/lib/server/connections-runtime";

export const dynamic = "force-dynamic";

/**
 * X accounts that match what a member typed into the invite field (`?q=`),
 * for suggestions; with `&exact=1`, the account that holds it as a handle,
 * which the list shows first. It says nothing about Bench: not whether an
 * account is a member, and no account's id (connections-handlers.ts).
 */
export async function GET(request: Request) {
  return handleConnectionsSearch(request, connectionsDependencies(after));
}
