import { serverEnv } from "@/app/lib/server/env";
import { handleFakeTurnkeyRequest } from "@/app/lib/server/fake-turnkey.dev";

export const dynamic = "force-dynamic";

/**
 * Dev builds only (`*.dev.ts`), with TURNKEY_FAKE=1: the fake Turnkey
 * organization's API for the browser. @turnkey/core sends its stamped
 * requests here instead of api.turnkey.com (TURNKEY_API_URL points here).
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ path: string[] }> }
) {
  if (!serverEnv.TURNKEY_FAKE)
    return new Response("Not found", { status: 404 });
  const { path } = await context.params;
  return handleFakeTurnkeyRequest(path.join("/"), request);
}
