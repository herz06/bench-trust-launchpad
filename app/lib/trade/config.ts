import { isAddress, type Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { TRADE_MAX_TIP_LAMPORTS, TRADE_MIN_TIP_LAMPORTS } from "../jito/tip";

/**
 * Where large trades go privately through Jito
 * (docs/creator-withdrawal-model.md, Fees: large trades): the band a
 * private trade's tip is drawn from, in lamports (protection.ts).
 */
export type TradeProtectionConfig = {
  tipLowLamports: bigint;
  tipHighLamports: bigint;
};

/**
 * `GET /api/trade/config`: what a browser needs to trade besides what it
 * reads from the chain. Public values only.
 */
export type TradeConfig = {
  cluster: string;
  /** The browser's RPC: the page reads the chain and sends trades through it. */
  rpcUrl: string;
  /**
   * Bench's program, whose records say which token a number is and which
   * pool is its own, and whose settings name the treasury. Always the
   * program this page was built with: `fetchTradeConfig` refuses an answer
   * that names another.
   */
  programId: Address;
  /**
   * Bench's treasury on this cluster, pinned in Bench's code
   * (app/lib/server/treasury-pins.ts; the verification round's N-05), to
   * which a trade's referral share goes: never what the browser's RPC
   * answers. `"chain"` on a local chain alone, whose own settings name it:
   * the page reads it there (use-trade.ts). `fetchTradeConfig` refuses an
   * answer with anything else.
   */
  treasury: Address | "chain";
  /**
   * Null where the cluster sends every trade the normal way. Also null
   * where the route's band isn't within the page's own limits
   * (TRADE_MIN_TIP_LAMPORTS to TRADE_MAX_TIP_LAMPORTS, low at most high):
   * the page then sends large trades the normal way too, so a wrong answer
   * can't make a member tip more than the limit.
   */
  protection: TradeProtectionConfig | null;
};

/** The route's band as the page may use it, or null (see `TradeConfig.protection`). */
function protectionOf(value: unknown): TradeProtectionConfig | null {
  if (typeof value !== "object" || value === null) return null;
  const { tipLowLamports, tipHighLamports } = value as Record<string, unknown>;
  if (
    typeof tipLowLamports !== "number" ||
    typeof tipHighLamports !== "number" ||
    !Number.isSafeInteger(tipLowLamports) ||
    !Number.isSafeInteger(tipHighLamports)
  )
    return null;
  const low = BigInt(tipLowLamports);
  const high = BigInt(tipHighLamports);
  if (
    low < TRADE_MIN_TIP_LAMPORTS ||
    high > TRADE_MAX_TIP_LAMPORTS ||
    low > high
  )
    return null;
  return { tipLowLamports: low, tipHighLamports: high };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class TradeConfigError extends Error {
  constructor(readonly status: number) {
    super(`Could not load what trading needs (${status})`);
    this.name = "TradeConfigError";
  }
}

/**
 * The trade config, as a page loads it with everything else.
 *
 * The program it names must be the one this page was built with
 * (`BENCH_PROGRAM_ADDRESS`). A trade believes that program's records of a
 * token (chain.ts), so a route's answer mustn't be able to put another
 * program in its place: one that names another is refused like one that
 * couldn't be read.
 */
export async function fetchTradeConfig(
  deps: { fetch?: FetchLike } = {}
): Promise<TradeConfig> {
  const response = await (deps.fetch ?? fetch)("/api/trade/config");
  if (!response.ok) throw new TradeConfigError(response.status);
  const body = (await response.json()) as Partial<
    Omit<TradeConfig, "protection" | "treasury">
  > & { protection?: unknown; treasury?: unknown };
  if (
    typeof body.cluster !== "string" ||
    typeof body.rpcUrl !== "string" ||
    body.programId !== BENCH_PROGRAM_ADDRESS
  )
    throw new TradeConfigError(response.status);
  const treasury = treasuryOf(body.treasury, body.cluster);
  if (treasury === null) throw new TradeConfigError(response.status);
  return {
    cluster: body.cluster,
    rpcUrl: body.rpcUrl,
    programId: BENCH_PROGRAM_ADDRESS,
    treasury,
    protection: protectionOf(body.protection),
  };
}

/**
 * The route's treasury as the page may use it: an address, or `"chain"` on
 * a local chain alone (see `TradeConfig.treasury`). Null for anything else,
 * which refuses the config.
 */
function treasuryOf(value: unknown, cluster: string): Address | "chain" | null {
  if (value === "chain") return cluster === "localnet" ? "chain" : null;
  return typeof value === "string" && isAddress(value) ? value : null;
}
