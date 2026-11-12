import { handleAcceptTerms } from "@/app/lib/server/onboarding-handlers";
import { onboardingDependencies } from "@/app/lib/server/onboarding-runtime";

export const dynamic = "force-dynamic";

/**
 * The signed-in member accepts Bench's terms, by their version: the first
 * step of signing up (onboarding-handlers.ts).
 */
export async function POST(request: Request) {
  return handleAcceptTerms(request, onboardingDependencies());
}
