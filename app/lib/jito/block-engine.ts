/**
 * Jito's block engine, as Bench's transactions reach it
 * (docs/creator-withdrawal-model.md, Pull without warning 5; Fees, large
 * trades): from the member's browser for a large trade, from Bench's
 * server for a pull. No server-only code, no key.
 *
 * Every endpoint answers a page from any site (checked 2026-11-19: each
 * one's preflight for `/api/v1/transactions` names the page's origin and
 * allows POST with `content-type`). Without a key each takes one request a
 * second per IP address, so a sender spreads its offers over several.
 *
 * - A request is Jito's JSON-RPC over `fetch`, with the one header that
 *   says it is JSON: nothing in it names the sender or carries a key, and
 *   nothing is cached.
 * - Every request has a time limit. An endpoint that doesn't answer in
 *   time is busy, as one that is rate limited or down is: its sender tries
 *   again later, or elsewhere.
 * - Only the kind of answer comes back, never its text: what an endpoint
 *   wrote is nobody's to show or to log. And an endpoint that took a
 *   transaction hasn't landed it: whether it landed is read from the chain.
 */
import type { Base64EncodedWireTransaction } from "@solana/kit";

/**
 * Jito's mainnet block engines: the global one (routed to the nearest) and
 * its eight regions, as answered on 2026-11-19.
 */
export const JITO_MAINNET_ENDPOINTS = [
  "https://mainnet.block-engine.jito.wtf",
  "https://ny.mainnet.block-engine.jito.wtf",
  "https://frankfurt.mainnet.block-engine.jito.wtf",
  "https://amsterdam.mainnet.block-engine.jito.wtf",
  "https://london.mainnet.block-engine.jito.wtf",
  "https://dublin.mainnet.block-engine.jito.wtf",
  "https://slc.mainnet.block-engine.jito.wtf",
  "https://tokyo.mainnet.block-engine.jito.wtf",
  "https://singapore.mainnet.block-engine.jito.wtf",
] as const;

/**
 * What an endpoint answered an offer: it took it, it was busy (a 429, a
 * 5xx, no answer in time, or no connection), or it refused it.
 */
export type BlockEngineAnswer = "accepted" | "busy" | "refused";

export type BlockEngineClient = {
  /** The endpoints this client offers to, in the order it tries them. */
  readonly endpoints: readonly string[];
  /**
   * Offers one signed transaction as a bundle of one
   * (`/api/v1/transactions`, `sendTransaction`, `bundleOnly=true`): it
   * lands only through Jito's auction, and a transaction that would fail
   * is dropped instead of landing with an error.
   */
  sendTransaction(
    endpoint: string,
    wire: Base64EncodedWireTransaction
  ): Promise<BlockEngineAnswer>;
  /** Offers a bundle (`/api/v1/bundles`, `sendBundle`): the pull's way. */
  sendBundle(
    endpoint: string,
    wires: readonly Base64EncodedWireTransaction[]
  ): Promise<BlockEngineAnswer>;
};

/**
 * How long a large trade is offered to Jito alone before the same signed
 * transaction also goes the normal way (send.ts). It can land only once:
 * it is one transaction with one signature.
 */
export const PRIVATE_WINDOW_MS = 3_000;

/** What `sendTrade` needs to send a trade privately. */
export type PrivateSend = {
  engine: BlockEngineClient;
  /** Default: PRIVATE_WINDOW_MS. */
  windowMs?: number;
};

/**
 * How long an endpoint gets to answer one request, reading its answer
 * included. One that takes longer is busy.
 */
export const BLOCK_ENGINE_TIMEOUT_MS = 10_000;

/** A client over `fetch`, with a time limit on every request. */
export function createBlockEngineClient(
  options: {
    endpoints?: readonly string[];
    fetch?: typeof fetch;
    timeoutMs?: number;
  } = {}
): BlockEngineClient {
  const endpoints = options.endpoints ?? JITO_MAINNET_ENDPOINTS;
  // Called as a plain function, never as a method of `options`: a browser's
  // own fetch refuses to run on another object. Without one given, the
  // page's fetch at the time of each request.
  const fetchImpl: (url: string, init: RequestInit) => Promise<Response> =
    options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? BLOCK_ENGINE_TIMEOUT_MS;

  /** One JSON-RPC call to `url`; only the kind of its answer comes back. */
  async function call(
    url: string,
    method: "sendTransaction" | "sendBundle",
    params: unknown[]
  ): Promise<BlockEngineAnswer> {
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        cache: "no-store",
        signal,
      });
    } catch {
      // No connection, or no answer in time.
      return "busy";
    }
    // Jito's rate limit, or a server that is down or overrun.
    if (response.status === 429 || response.status >= 500) return "busy";
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      // An answer the time limit cut off is no answer; one that isn't JSON
      // took nothing.
      return signal.aborted ? "busy" : "refused";
    }
    // The result is the transaction's signature or the bundle's id. Bench
    // follows the signature on the chain instead.
    const result =
      typeof body === "object" && body !== null
        ? (body as { result?: unknown }).result
        : undefined;
    return response.ok && typeof result === "string" ? "accepted" : "refused";
  }

  /** An endpoint as configured, without the slash it may end with. */
  const base = (endpoint: string) => endpoint.replace(/\/+$/, "");
  return {
    endpoints,
    sendTransaction: (endpoint, wire) =>
      call(
        `${base(endpoint)}/api/v1/transactions?bundleOnly=true`,
        "sendTransaction",
        [wire, { encoding: "base64" }]
      ),
    sendBundle: (endpoint, wires) =>
      call(`${base(endpoint)}/api/v1/bundles`, "sendBundle", [
        [...wires],
        { encoding: "base64" },
      ]),
  };
}
