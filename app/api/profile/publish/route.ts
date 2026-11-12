import { handlePublishProfile } from "@/app/lib/server/profile-handlers";
import { profileDependencies } from "@/app/lib/server/profile-runtime";

export const dynamic = "force-dynamic";

/**
 * `{}`: the signed-in member publishes their own profile, for good. Answers
 * when it was published, now or before; never cached (profile-handlers.ts).
 */
export async function POST(request: Request) {
  return handlePublishProfile(request, profileDependencies());
}
