import { handleMyPeople } from "@/app/lib/server/people-handlers";
import { myPeopleDependencies } from "@/app/lib/server/people-runtime";

export const dynamic = "force-dynamic";

/**
 * The people the signed-in member may see behind tokens besides the public
 * profiles: themselves, their connections and the members who invited them.
 * For their own browser, and never cached (people-handlers.ts).
 */
export async function GET() {
  return handleMyPeople(myPeopleDependencies);
}
