import { foundersMapDependencies } from "@/app/lib/server/founders-map-runtime";
import { handleFoundersMap } from "@/app/lib/server/market-map-handlers";

// Answered on every request, for the session it comes with, never at build
// time.
export const dynamic = "force-dynamic";

/**
 * The Map's tokens and lines: every token on Bench's list, live or in its
 * trusted sale, and every connection between members, by token number.
 * For founders only until the Map opens to everyone; anyone else is
 * refused before anything is read, and no answer is kept by anyone
 * (market-map-handlers.ts, market-map.ts).
 */
export async function GET() {
  return handleFoundersMap(foundersMapDependencies());
}
