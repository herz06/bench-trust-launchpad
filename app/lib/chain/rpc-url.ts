/**
 * The rule for the RPC that Bench's server and its admin scripts ask (the
 * second review's H-13): https, unless it is on this machine. Whoever
 * answers for that RPC decides what Bench's jobs read of the chain, and is
 * handed what they sign; over plain http, anyone on the way could. The
 * provider itself (Helius or Alchemy) is trusted, which the docs say.
 *
 * No server-only code: env.ts and the scripts share it.
 */

/** Hosts on this machine: a local validator or a local chain, which no one else on the way can answer for. */
export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
]);

/**
 * Why `value` can't be an RPC Bench signs against, or null: not a URL, or
 * not https where the host isn't this machine's. The reason never names
 * the URL, which may carry an API key.
 */
export function rpcUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "isn't a URL";
  }
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) return null;
  return "must be https (http only for an RPC on this machine)";
}
