import { z } from "zod";
import { serverEnv } from "@/app/lib/server/env";
import {
  FakeTurnkeyError,
  fakeXAuthorizationCode,
} from "@/app/lib/server/fake-turnkey.dev";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { xHandleSchema } from "@/app/lib/x-handle";

export const dynamic = "force-dynamic";

const requestSchema = z.object({
  handle: xHandleSchema,
  clientId: z.string(),
  redirectUri: z.string(),
  state: z.string().min(1).max(512),
  codeChallenge: z.string().min(1).max(128),
  codeChallengeMethod: z.string(),
});

/**
 * Dev builds only, with TURNKEY_FAKE=1: the fake X login's "Authorize app"
 * button. It answers where to send the browser: the X app's callback with an
 * authorization code for the chosen handle, as X would.
 */
export async function POST(request: Request) {
  if (!serverEnv.TURNKEY_FAKE)
    return new Response("Not found", { status: 404 });
  if (!isSameOrigin(request))
    return Response.json({ error: "Cross-site request" }, { status: 403 });
  const parsed = requestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!parsed.success)
    return Response.json({ error: "Pick a valid X handle" }, { status: 400 });
  try {
    const code = fakeXAuthorizationCode(parsed.data);
    const location = new URL(parsed.data.redirectUri);
    location.searchParams.set("code", code);
    location.searchParams.set("state", parsed.data.state);
    return Response.json({ location: location.toString() });
  } catch (error) {
    return Response.json(
      {
        error:
          error instanceof FakeTurnkeyError
            ? error.message
            : "The fake X login failed",
      },
      { status: 400 }
    );
  }
}
