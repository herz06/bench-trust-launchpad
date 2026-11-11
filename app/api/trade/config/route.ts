import { BENCH_PROGRAM_ADDRESS } from "@/app/generated/bench";
import { serverEnv } from "@/app/lib/server/env";

// Read from the environment on every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * What a browser needs to trade, besides what it reads from the chain
 * itself: which cluster, which RPC to read and send through, and Bench's
 * program (whose settings name the treasury, and so the referral account:
 * app/lib/trade/referral.ts). Public values only: `rpcUrl` is the browser's
 * RPC (PUBLIC_SOLANA_RPC_URL or the cluster's public endpoint), never the
 * server's SOLANA_RPC_URL, which may carry an API key.
 *
 * A page loads this with everything else. It is the only thing a trade
 * asks of Bench's server: the trade itself is built, signed and sent in the
 * member's browser (docs/docs-index.md, step 9).
 */
export async function GET() {
  try {
    return Response.json(
      {
        cluster: serverEnv.SOLANA_CLUSTER,
        rpcUrl: serverEnv.PUBLIC_SOLANA_RPC_URL,
        programId: BENCH_PROGRAM_ADDRESS,
      },
      // The same for everyone, and it changes only with a deploy.
      { headers: { "cache-control": "public, max-age=60, s-maxage=60" } }
    );
  } catch {
    console.error("[trade] config: the server environment is missing");
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "Trading isn't configured on this server",
        },
      },
      { status: 503, headers: { "cache-control": "no-store" } }
    );
  }
}
