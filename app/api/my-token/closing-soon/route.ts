import { after } from "next/server";
import { handleClosingSoon } from "@/app/lib/server/closing-soon-handlers";
import { closingSoonDependencies } from "@/app/lib/server/closing-soon-runtime";

export const dynamic = "force-dynamic";

/**
 * The signed-in owner's own "closing soon" signal: until when it shows, in
 * Unix seconds, or null where none is active. For My Token's box, and
 * never cached (closing-soon-handlers.ts).
 */
export async function GET() {
  return handleClosingSoon(closingSoonDependencies(after));
}
