/**
 * The go-live job, and the catch-up run after it: opens the token of every
 * member with at least one connection, in token-number order
 * (app/lib/server/open-tokens-job.ts; docs/connections-and-approvals.md §3–4).
 *
 *   npm run open-tokens -- --dry-run
 *   npm run open-tokens -- --run --max-sol 0.5
 *   npm run open-tokens -- --prepare-files
 *
 * `--prepare-files` uploads, ahead of their tokens, the metadata files of the
 * members who finished signing up and have no token (token-files.ts), and
 * sends nothing on-chain: before the go-live run, so that it doesn't wait for
 * arweave.net.
 *
 * Runs under node (the Turbo upload worker needs a node binary), with the
 * server's settings from the environment or .env.local. Prints counts only;
 * a failure names the member's internal id. Exit code 0 when everything
 * checked out (dry run), every token is open (run) or every file is kept
 * (prepare-files), 1 otherwise, 2 for a usage error.
 */
import { serverEnv } from "../app/lib/server/env";
import {
  checkClusterAtStart,
  checkDatabaseRoleAtStart,
} from "../app/lib/server/server-keys-start";
import {
  jobOperations,
  OPEN_TOKENS_USAGE,
  parseOpenTokensArguments,
  runOpenTokensJob,
  runPrepareTokenFiles,
  UsageError,
} from "../app/lib/server/open-tokens-job";
import {
  createAccountReader,
  tokenNumbersTaken,
} from "../app/lib/server/token-chain";
import { prepareTokenFile } from "../app/lib/server/token-files";
import {
  connectedMemberIds,
  countMembersWithoutWallet,
  finishedMemberNumbers,
} from "../app/lib/server/token-members";
import {
  createOpeningDependencies,
  createTokenFileDependencies,
} from "../app/lib/server/token-opening-runtime";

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

let parsed: ReturnType<typeof parseOpenTokensArguments>;
try {
  parsed = parseOpenTokensArguments(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(`[open-tokens] ${error.message}\n\n${OPEN_TOKENS_USAGE}`);
  process.exit(2);
}
if (parsed.help) {
  console.log(OPEN_TOKENS_USAGE);
  process.exit(0);
}

let code = 1;
try {
  // The database connection's role first, as the server checks it (the
  // follow-up round's 04-14): in production nothing runs until it is read.
  await checkDatabaseRoleAtStart();
  // And that the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30).
  await checkClusterAtStart();
  if (parsed.options.mode === "prepare-files") {
    const files = await createTokenFileDependencies();
    const accounts = createAccountReader(serverEnv.SOLANA_RPC_URL);
    const report = await runPrepareTokenFiles(parsed.options, {
      finishedMemberNumbers: () => finishedMemberNumbers(),
      numbersWithToken: (numbers) => tokenNumbersTaken(accounts, numbers),
      prepare: (number) => prepareTokenFile(number, files),
      print: (line) => console.log(line),
    });
    code = report.ok ? 0 : 1;
  } else {
    const opening = await createOpeningDependencies();
    const report = await runOpenTokensJob(parsed.options, {
      ...jobOperations(opening),
      connectedMemberIds: () => connectedMemberIds(),
      countMembersWithoutWallet: () => countMembersWithoutWallet(),
      print: (line) => console.log(line),
    });
    code = report.ok ? 0 : 1;
  }
} catch (error) {
  console.error(`[open-tokens] stopped: ${redacted(error)}`);
}
// The database pool would keep the process alive.
process.exit(code);
