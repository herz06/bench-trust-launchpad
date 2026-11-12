import { handleSignUpProfile } from "@/app/lib/server/onboarding-handlers";
import { onboardingDependencies } from "@/app/lib/server/onboarding-runtime";

export const dynamic = "force-dynamic";

/**
 * The signed-in member's Bench handle, display name and email address: the
 * handle and the name are saved, and a six-digit code is mailed to the
 * address (onboarding-handlers.ts).
 */
export async function POST(request: Request) {
  return handleSignUpProfile(request, onboardingDependencies());
}
