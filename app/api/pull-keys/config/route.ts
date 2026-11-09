import { BENCH_PROGRAM_ADDRESS } from "@/app/generated/bench";
import { benchPayer } from "@/app/lib/server/bench-payer";
import { serverEnv } from "@/app/lib/server/env";

// Read from the environment on every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * What the browser needs to build a pull-key transaction. Public values only:
 * `rpcUrl` is the browser's RPC (PUBLIC_SOLANA_RPC_URL or the cluster's public
 * endpoint), never the server's SOLANA_RPC_URL, which may carry an API key.
 */
export async function GET() {
  try {
    const payer = await benchPayer();
    return Response.json({
      cluster: serverEnv.SOLANA_CLUSTER,
      rpcUrl: serverEnv.PUBLIC_SOLANA_RPC_URL,
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer: payer.address,
      rpId: serverEnv.PASSKEY_RP_ID,
      origin: serverEnv.PASSKEY_ORIGIN,
    });
  } catch {
    console.error(
      "[pull-keys] config: the server environment or Bench's payer is missing"
    );
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "Pull keys aren't configured on this server",
        },
      },
      { status: 503 }
    );
  }
}
