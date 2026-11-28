/**
 * The `<rpc-url>` an admin script is given (the second review's H-13): https,
 * or http on this machine only (app/lib/chain/rpc-url.ts), as the server's
 * own SOLANA_RPC_URL. A script signs against what that RPC answers, with the
 * admin's key, so nobody on the way may answer for the chain. The refusal
 * never names the URL, which may carry an API key.
 */
import { rpcUrlProblem } from "../../app/lib/chain/rpc-url";

/** Why `value` can't be an admin script's RPC, or null. */
export function rpcArgumentRefusal(value: string): string | null {
  const problem = rpcUrlProblem(value);
  return problem ? `the RPC URL ${problem}` : null;
}

/** Ends the script, with the reason, for an RPC URL `rpcArgumentRefusal` refuses. */
export function requireSecureRpcUrl(value: string): void {
  const refusal = rpcArgumentRefusal(value);
  if (!refusal) return;
  console.error(refusal);
  process.exit(1);
}
