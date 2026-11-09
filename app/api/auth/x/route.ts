import { handleXSignIn } from "@/app/lib/server/auth-handlers";
import { serverEnv } from "@/app/lib/server/env";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { createSession } from "@/app/lib/server/session";
import { turnkeyServer } from "@/app/lib/server/turnkey-server";
import { signInWithXAndTurnkey } from "@/app/lib/server/x-sign-in";

export const dynamic = "force-dynamic";

/** Completes "Sign in with X" (auth-handlers.ts, x-sign-in.ts). */
export async function POST(request: Request) {
  return handleXSignIn(request, {
    sameOrigin: isSameOrigin,
    configured: serverEnv.SIGN_IN_CONFIGURED,
    signIn: async (input) =>
      signInWithXAndTurnkey(await turnkeyServer(), input),
    createSession,
  });
}
