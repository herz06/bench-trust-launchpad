import { handlePublicPeople } from "@/app/lib/server/people-handlers";
import { publicPeopleDependencies } from "@/app/lib/server/market-runtime";

// Answered from what the server keeps on every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * The profiles everyone may see: who is behind a token, for the owners who
 * published their profile or have pulled the liquidity of their token.
 * Public and the same for everyone, signed in or not: no session is read
 * and nothing is taken from the request (people-handlers.ts).
 */
export async function GET() {
  return handlePublicPeople(publicPeopleDependencies);
}
