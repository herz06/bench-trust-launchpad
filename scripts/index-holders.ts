/**
 * Keeps every live token's holders in the database: what the leaderboard is
 * answered from once there are more live tokens than it reads on demand
 * (app/lib/server/index-holders.ts; docs/docs-index.md, step 9, part 9).
 *
 *   npm run index-holders -- --dry-run
 *   npm run index-holders -- --run
 *
 * Runs under node, with the server's settings from the environment or
 * .env.local (SOLANA_RPC_URL, and DATABASE_URL, which only a run connects
 * to). It needs no key: it sends nothing. It prints counts only: no wallet,
 * no token and no amount (docs/connections-and-approvals.md, Hidden wallets
 * 1). Exit code 0 when no token failed, 1 otherwise, 2 for a usage error,
 * 3 when another run holds the job's lock (job-lock.ts: a run takes it).
 */
import { serverEnv } from "../app/lib/server/env";
import { runLocked } from "../app/lib/server/job-lock";
import {
  checkClusterAtStart,
  checkDatabaseRoleAtStart,
} from "../app/lib/server/server-keys-start";
import {
  INDEX_HOLDERS_USAGE,
  indexHolders,
  IndexHoldersUsageError,
  parseIndexHoldersArguments,
} from "../app/lib/server/index-holders";
import { createIndexHoldersDependencies } from "../app/lib/server/index-holders-runtime";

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

let parsed: ReturnType<typeof parseIndexHoldersArguments>;
try {
  parsed = parseIndexHoldersArguments(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof IndexHoldersUsageError)) throw error;
  console.error(`[index-holders] ${error.message}\n\n${INDEX_HOLDERS_USAGE}`);
  process.exit(2);
}
if (parsed.help) {
  console.log(INDEX_HOLDERS_USAGE);
  process.exit(0);
}

let code = 1;
try {
  // The database connection's role first, as the server checks it (the
  // follow-up round's 04-14): in production nothing runs until it is read.
  await checkDatabaseRoleAtStart();
  // And that the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30).
  await checkClusterAtStart();
  const { options } = parsed;
  const run = async () => {
    const report = await indexHolders(
      createIndexHoldersDependencies({ print: (line) => console.log(line) }),
      options
    );
    return report.ok ? 0 : 1;
  };
  code =
    options.mode === "run"
      ? await runLocked("index-holders", run)
      : await run();
} catch (error) {
  // What fails for one token is counted, and nothing of it printed: what
  // gets here is the settings, or the listing of the live tokens.
  console.error(`[index-holders] stopped: ${redacted(error)}`);
}
// The database pool would keep the process alive.
process.exit(code);
