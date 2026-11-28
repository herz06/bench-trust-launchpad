import { after } from "next/server";
import { handleTurnkeyWebhook } from "@/app/lib/server/turnkey-watch";
import { turnkeyWebhookDependencies } from "@/app/lib/server/turnkey-watch-runtime";

export const dynamic = "force-dynamic";

/**
 * Turnkey's signed deliveries of the activities in Bench's organization and
 * its members' (the parent's ACTIVITY_UPDATES webhook): alerts on exports,
 * new API keys, logins without Bench's profile and the like
 * (turnkey-watch.ts; the verification round's R-H-07 and N01-X1).
 */
export async function POST(request: Request) {
  return handleTurnkeyWebhook(request, turnkeyWebhookDependencies(after));
}
