import { handleTurnkeyRefusalReport } from "@/app/lib/server/turnkey-refusal-report";
import { refusalReportDependencies } from "@/app/lib/server/turnkey-refusal-report-runtime";

export const dynamic = "force-dynamic";

/**
 * A signed-in member's browser reporting that Turnkey refused one of its
 * calls for the rate or the signing quota: an alert naming the member
 * (turnkey-refusal-report.ts; the verification round's N-01).
 */
export async function POST(request: Request) {
  return handleTurnkeyRefusalReport(request, refusalReportDependencies);
}
