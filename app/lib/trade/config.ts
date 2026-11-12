import type { Address } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";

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
};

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
  const body = (await response.json()) as Partial<TradeConfig>;
  if (
    typeof body.cluster !== "string" ||
    typeof body.rpcUrl !== "string" ||
    body.programId !== BENCH_PROGRAM_ADDRESS
  )
    throw new TradeConfigError(response.status);
  return {
    cluster: body.cluster,
    rpcUrl: body.rpcUrl,
    programId: BENCH_PROGRAM_ADDRESS,
  };
}
