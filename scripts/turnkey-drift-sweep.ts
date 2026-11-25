/**
 * The go-live sweep: every member with a wallet, checked against Turnkey's
 * record without a sign-in, the drift check included
 * (app/lib/server/turnkey-drift-sweep.ts). Read-only.
 *
 *   npm run turnkey:drift-sweep
 *
 * Runs under node with the server's settings from the environment or
 * .env.local, one Turnkey request a second. Prints counts, and the internal
 * ids of members whose record isn't clean; never a wallet. Exit code 0 when
 * every member checked out, 1 otherwise.
 */
import { serverEnv } from "../app/lib/server/env";
import { checkWithTurnkey } from "../app/lib/server/token-opening-runtime";
import {
  membersWithWallets,
  sweepTurnkeyDrift,
} from "../app/lib/server/turnkey-drift-sweep";

/** An error's text without the server's RPC URL or any API key in it. */
function redacted(error: unknown): string {
  let text =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  try {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    if (rpcUrl) text = text.split(rpcUrl).join("[SOLANA_RPC_URL]");
  } catch {
    // Settings that don't parse name no secret either.
  }
  return text.replace(/(api[-_]?key=)[^&\s"']+/gi, "$1[redacted]");
}

let code = 1;
try {
  const result = await sweepTurnkeyDrift({
    members: () => membersWithWallets(),
    check: checkWithTurnkey,
    onFailure: (id, error) =>
      console.error(`[drift-sweep] ${id} not checked: ${redacted(error)}`),
  });
  console.log(`[drift-sweep] ${result.checked} members checked out`);
  for (const [label, ids] of [
    ["a way in Bench didn't make", result.drifted],
    ["a wallet that isn't the saved one", result.mismatched],
    ["not checked", result.failed],
  ] as const) {
    if (ids.length) console.log(`[drift-sweep] ${label}: ${ids.join(", ")}`);
  }
  code =
    result.drifted.length + result.mismatched.length + result.failed.length
      ? 1
      : 0;
} catch (error) {
  console.error(`[drift-sweep] stopped: ${redacted(error)}`);
}
// The database pool would keep the process alive.
process.exit(code);
