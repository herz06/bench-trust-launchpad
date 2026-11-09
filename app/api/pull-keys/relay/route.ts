import { z } from "zod";
import { benchPayer } from "@/app/lib/server/bench-payer";
import { serverEnv } from "@/app/lib/server/env";
import {
  RelayError,
  relayPullKeyTransaction,
  type RelayDependencies,
  type RelayErrorCode,
} from "@/app/lib/server/pull-key-relay";
import { allowPullKeyRelay } from "@/app/lib/server/rate-limit";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import { memberWallet } from "@/app/lib/server/wallets";

const requestSchema = z.object({
  memberId: z.uuid(),
  transaction: z.string().min(1).max(4096),
});

function errorResponse(
  code: RelayErrorCode,
  message: string,
  status: number,
  logs?: readonly string[]
) {
  return Response.json(
    { error: { code, message, ...(logs ? { logs } : {}) } },
    { status }
  );
}

/**
 * Dev builds only: the signer for dev members' wallets. Production builds
 * replace NODE_ENV with "production" and drop this branch, dev module included
 * (scripts/check-production-build.mjs checks).
 */
async function devSigner(): Promise<RelayDependencies["signAsMember"]> {
  if (process.env.NODE_ENV !== "production") {
    const { signAsDevMember } = await import("@/app/lib/server/dev-signer.dev");
    return signAsDevMember;
  }
  return undefined;
}

/**
 * Relays a member's pull-key transaction (pull-key-relay.ts). Until sign-in
 * exists, the member comes from the request, which only dev builds with dev
 * mocks accept; later it comes from the session. Logs carry error codes only,
 * never a member with a wallet.
 */
export async function POST(request: Request) {
  const parsed = requestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!parsed.success)
    return errorResponse(
      "bad_request",
      "Expected { memberId, transaction }",
      400
    );

  try {
    if (!serverEnv.DEV_MOCKS)
      return errorResponse("unknown_member", "Sign in first", 401);
    const result = await relayPullKeyTransaction(parsed.data, {
      memberWallet: (memberId) => memberWallet(memberId),
      benchPayer: await benchPayer(),
      rpc: createRelayRpc(serverEnv.SOLANA_RPC_URL),
      allow: allowPullKeyRelay,
      signAsMember: await devSigner(),
    });
    return Response.json({ signature: result.signature });
  } catch (error) {
    if (error instanceof RelayError) {
      console.error(`[pull-keys] relay refused: ${error.code}`);
      return errorResponse(error.code, error.message, error.status, error.logs);
    }
    console.error("[pull-keys] relay failed");
    return errorResponse("send_failed", "The relay failed", 502);
  }
}
