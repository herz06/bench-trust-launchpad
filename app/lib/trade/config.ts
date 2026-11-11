import type { Address } from "@solana/kit";

/**
 * `GET /api/trade/config`: what a browser needs to trade besides what it
 * reads from the chain. Public values only.
 */
export type TradeConfig = {
  cluster: string;
  /** The browser's RPC: the page reads the chain and sends trades through it. */
  rpcUrl: string;
  /** Bench's program, whose settings name the treasury. */
  programId: Address;
};

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class TradeConfigError extends Error {
  constructor(readonly status: number) {
    super(`Could not load what trading needs (${status})`);
    this.name = "TradeConfigError";
  }
}

/** The trade config, as a page loads it with everything else. */
export async function fetchTradeConfig(
  deps: { fetch?: FetchLike } = {}
): Promise<TradeConfig> {
  const response = await (deps.fetch ?? fetch)("/api/trade/config");
  if (!response.ok) throw new TradeConfigError(response.status);
  const body = (await response.json()) as Partial<TradeConfig>;
  if (
    typeof body.cluster !== "string" ||
    typeof body.rpcUrl !== "string" ||
    typeof body.programId !== "string"
  )
    throw new TradeConfigError(response.status);
  return {
    cluster: body.cluster,
    rpcUrl: body.rpcUrl,
    programId: body.programId,
  };
}
