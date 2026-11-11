import { handleMe } from "@/app/lib/server/auth-handlers";
import { meDependencies } from "@/app/lib/server/me";

export const dynamic = "force-dynamic";

/** The signed-in member and their own wallet, for their own browser (auth-handlers.ts). */
export async function GET() {
  return handleMe(meDependencies);
}
