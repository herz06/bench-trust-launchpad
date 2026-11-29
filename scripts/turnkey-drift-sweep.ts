/**
 * The go-live sweep: every member with a wallet, checked against Turnkey's
 * record without a sign-in, the drift check included, with sign-in's rules:
 * at most one live key, and that one Bench's session under its profile
 * (app/lib/server/turnkey-drift-sweep.ts; the verification round's N-18).
 * Read-only.
 *
 *   npm run turnkey:drift-sweep
 *
 * Runs under node with the server's settings from the environment or
 * .env.local, with the scripts' own Turnkey key in production
 * (app/lib/server/turnkey-api-key.ts), one Turnkey request a second. Prints
 * counts, and the internal ids of members whose record isn't clean, with
 * the reason; never a wallet. Exit code 0 when every member checked out, 1
 * otherwise.
 */
import { serverEnv } from "../app/lib/server/env";
import { checkDatabaseRoleAtStart } from "../app/lib/server/server-keys-start";
import { checkWithTurnkey } from "../app/lib/server/token-opening-runtime";
import {
  driftSweepRules,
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
  // The database connection's role first, as the server checks it (the
  // follow-up round's 04-14): in production nothing runs until it is read.
  await checkDatabaseRoleAtStart();
  const rules = driftSweepRules(serverEnv.TURNKEY_SESSION_PROFILE_ID);
  const result = await sweepTurnkeyDrift({
    members: () => membersWithWallets(),
    check: (member) => checkWithTurnkey(member, rules),
    onFailure: (id, error) =>
      console.error(`[drift-sweep] ${id} not checked: ${redacted(error)}`),
    onDrift: (id, reason) => console.log(`[drift-sweep] ${id}: ${reason}`),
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
