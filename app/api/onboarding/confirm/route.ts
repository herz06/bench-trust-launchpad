import { handleConfirmEmail } from "@/app/lib/server/onboarding-handlers";
import { onboardingDependencies } from "@/app/lib/server/onboarding-runtime";

export const dynamic = "force-dynamic";

/**
 * The signed-in member confirms their email address with the code from the
 * mail, which finishes signing up (onboarding-handlers.ts).
 */
export async function POST(request: Request) {
  return handleConfirmEmail(request, onboardingDependencies());
}
