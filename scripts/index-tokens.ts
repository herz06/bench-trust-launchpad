/**
 * Reads what Bench's own program did on live tokens into the database
 * (pulls, fee claims and collections), and checks every pull for
 * SOL taken out of its pool just before it (app/lib/server/index-tokens.ts;
 * docs/docs-index.md, step 8; docs/creator-withdrawal-model.md, Pull without
 * warning 7).
 *
 *   npm run index-tokens -- --dry-run
 *   npm run index-tokens -- --run [--read-limit <n>] [--check-limit <n>]
 *   npm run index-tokens -- --report [--noted]
 *
 * Runs under node, with the server's settings from the environment or
 * .env.local (SOLANA_RPC_URL and DATABASE_URL). It needs no key: it sends
 * nothing. A run and a dry run print counts, and the mint of a token whose
 * reading needs a person. The report prints what waits for a decision with
 * its signatures and validators, which are public on the chain; it reads
 * only the database, so it works while the RPC can't be reached. Exit code
 * 0 when nothing failed and nothing waits for a decision, 1 otherwise, 2
 * for a usage error, 3 when another run holds the job's lock (job-lock.ts:
 * a run takes it; a dry run and the report don't).
 */
import { serverEnv } from "../app/lib/server/env";
import { runLocked } from "../app/lib/server/job-lock";
import {
  checkClusterAtStart,
  checkDatabaseRoleAtStart,
} from "../app/lib/server/server-keys-start";
import {
  INDEX_TOKENS_USAGE,
  indexTokens,
  IndexUsageError,
  parseIndexTokensArguments,
} from "../app/lib/server/index-tokens";
import { createIndexDependencies } from "../app/lib/server/index-tokens-runtime";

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

let parsed: ReturnType<typeof parseIndexTokensArguments>;
try {
  parsed = parseIndexTokensArguments(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof IndexUsageError)) throw error;
  console.error(`[index-tokens] ${error.message}\n\n${INDEX_TOKENS_USAGE}`);
  process.exit(2);
}
if (parsed.help) {
  console.log(INDEX_TOKENS_USAGE);
  process.exit(0);
}

let code = 1;
try {
  // The database connection's role first, as the server checks it (the
  // follow-up round's 04-14): in production nothing runs until it is read.
  await checkDatabaseRoleAtStart();
  // And that the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30).
  await checkClusterAtStart();
  const { options, readLimit, checkLimit } = parsed;
  const run = async () => {
    const report = await indexTokens(
      createIndexDependencies({
        print: (line) => console.log(line),
        readLimit,
        checkLimit,
      }),
      options
    );
    return report.ok ? 0 : 1;
  };
  code =
    options.mode === "run" ? await runLocked("index-tokens", run) : await run();
} catch (error) {
  console.error(`[index-tokens] stopped: ${redacted(error)}`);
}
// The database pool would keep the process alive.
process.exit(code);
