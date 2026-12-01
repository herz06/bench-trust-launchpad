/**
 * The catch-up job for closed sales (app/lib/server/launcher.ts;
 * docs/creator-withdrawal-model.md, Closing the trusted sale): launches
 * every closed sale, pays out the depositors of every live token, and closes
 * the empty tickets whose approval has expired; then fee collections and
 * the treasury. A close's own follow-up launches and pays out
 * right away; this settles whatever that left unfinished.
 *
 *   npm run settle-sales -- --dry-run
 *   npm run settle-sales -- --run --max-sol 2
 *
 * --max-sol counts what the run signs and lends as it goes (every fee at its
 * highest, every rent lent, never the balance the RPC reports). 2 SOL lets
 * one run launch and pay out a sale of up to about 2,700 depositors; a
 * larger one is passed over, said in a line marked [alert], and is launched
 * by a run with a larger --max-sol. A sale's book rent comes back with its
 * last payout. A sale whose fill needs more than bench_payer holds is passed
 * over the same way, with the shortfall, and the other sales go on: it
 * launches once bench_payer is funded (the follow-up round's 03-4).
 *
 * Every run of a day together counts at most SETTLE_SALES_DAILY_MAX_SOL
 * (40 SOL by default; decided 2026-11-28 at 20, doubled the same day), in the database
 * (app/lib/server/payer-budget.ts: createJobDayCeiling): a run sets aside
 * its --max-sol, or what is left of the day if that is less, before it
 * sends anything, and gives back what it didn't count. A sale that needs
 * more than the day leaves is passed over in a line marked [alert]; a day
 * used up sends nothing until the day (UTC) is over. Rent that comes back
 * later isn't credited to the day.
 *
 * Runs under node, with the server's settings from the environment or
 * .env.local (SOLANA_RPC_URL and BENCH_PAYER_KEYPAIR_PATH; DATABASE_URL and
 * WALLET_ENCRYPTION_KEY for the orders' trust levels, which a launch reveals
 * and a finished payout deletes: everything else is read from the chain).
 * Prints counts only:
 * no wallet, mint, member or signature. Exit code 0 when everything checked
 * out (dry run) or nothing failed (run), 1 otherwise, 2 for a usage error,
 * 3 when another run holds the job's lock (job-lock.ts): a run takes it, so
 * that two never settle at once, whoever started them.
 */
import { serverEnv } from "../app/lib/server/env";
import { runLocked } from "../app/lib/server/job-lock";
import {
  parseSettleSalesArguments,
  SETTLE_SALES_USAGE,
  settleSales,
  SettleUsageError,
} from "../app/lib/server/launcher";
import { createSettleDependencies } from "../app/lib/server/launcher-runtime";
import { checkClusterAtStart } from "../app/lib/server/server-keys-start";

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

let parsed: ReturnType<typeof parseSettleSalesArguments>;
try {
  parsed = parseSettleSalesArguments(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof SettleUsageError)) throw error;
  console.error(`[settle-sales] ${error.message}\n\n${SETTLE_SALES_USAGE}`);
  process.exit(2);
}
if (parsed.help) {
  console.log(SETTLE_SALES_USAGE);
  process.exit(0);
}

let code = 1;
try {
  // That the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30), before
  // anything is read or sent; the database's role is checked just after
  // (createSettleDependencies).
  await checkClusterAtStart();
  const { options } = parsed;
  const run = async () => {
    const report = await settleSales(
      await createSettleDependencies({ print: (line) => console.log(line) }),
      options
    );
    return report.ok ? 0 : 1;
  };
  code =
    options.mode === "run" ? await runLocked("settle-sales", run) : await run();
} catch (error) {
  console.error(`[settle-sales] stopped: ${redacted(error)}`);
}
// An RPC connection kept alive would hold the process open.
process.exit(code);
