import { handleOnboardingState } from "@/app/lib/server/onboarding-handlers";
import { onboardingDependencies } from "@/app/lib/server/onboarding-runtime";

export const dynamic = "force-dynamic";

/**
 * Where the signed-in member stands with signing up: the terms, their Bench
 * handle and name, and the code they are still to enter. For their own
 * browser, and never cached (onboarding-handlers.ts).
 */
export async function GET(request: Request) {
  return handleOnboardingState(request, onboardingDependencies());
}
