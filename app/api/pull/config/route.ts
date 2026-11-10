import { BENCH_PROGRAM_ADDRESS } from "@/app/generated/bench";
import { readPullConfig } from "@/app/lib/server/pull-runtime";

// Read from the environment on every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * What a page needs to build a pull, besides what it reads from the chain:
 * public values only (`rpcUrl` is the browser's RPC, never the server's).
 *
 * A page loads this with everything else, for every visitor alike, never at
 * the moment an owner pulls: nothing may be asked of Bench between the
 * owner's decision and the pull itself (docs/creator-withdrawal-model.md,
 * Pull without warning 2 and 3).
 */
export async function GET() {
  try {
    return Response.json(await readPullConfig(BENCH_PROGRAM_ADDRESS));
  } catch {
    console.error(
      "[pull] config: the server environment or Bench's payer is missing"
    );
    return Response.json(
      {
        error: {
          code: "not_configured",
          message: "Pulls aren't configured on this server",
        },
      },
      { status: 503 }
    );
  }
}
