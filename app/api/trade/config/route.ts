import { BENCH_PROGRAM_ADDRESS } from "@/app/generated/bench";
import { serverEnv } from "@/app/lib/server/env";
import { readJitoTipFigures, tradeTipBand } from "@/app/lib/server/jito-tips";
import { TRADE_PATHS } from "@/app/lib/server/trade-paths";
import { TREASURY_PINS } from "@/app/lib/server/treasury-pins";

// Read from the environment on every request, never at build time.
export const dynamic = "force-dynamic";

/**
 * What a browser needs to trade, besides what it reads from the chain
 * itself: which cluster, which RPC to read and send through, Bench's
 * program, Bench's treasury on this cluster, pinned in Bench's code
 * (treasury-pins.ts; the referral account follows from it:
 * app/lib/trade/referral.ts), and where large trades go privately through
 * Jito, the band their tip is drawn from (`protection`, from Jito's live
 * figures: app/lib/server/jito-tips.ts; null on a cluster that sends every
 * trade the normal way). Public values only: `rpcUrl` is the browser's RPC
 * (PUBLIC_SOLANA_RPC_URL or the cluster's public endpoint), never the
 * server's SOLANA_RPC_URL, which may carry an API key.
 *
 * A page loads this with everything else. It is the only thing a trade
 * asks of Bench's server: the trade itself is built, signed and sent in the
 * member's browser (docs/docs-index.md, step 9).
 */
export async function GET() {
  try {
    const cluster = serverEnv.SOLANA_CLUSTER;
    const band =
      TRADE_PATHS[cluster] === "jito"
        ? tradeTipBand(await readJitoTipFigures())
        : null;
    return Response.json(
      {
        cluster,
        rpcUrl: serverEnv.PUBLIC_SOLANA_RPC_URL,
        programId: BENCH_PROGRAM_ADDRESS,
        treasury: TREASURY_PINS[cluster],
        protection: band && {
          tipLowLamports: Number(band.low),
          tipHighLamports: Number(band.high),
        },
      },
      // The same for everyone; the tip band follows Jito's figures, which
      // are read at most once a minute anyway.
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
