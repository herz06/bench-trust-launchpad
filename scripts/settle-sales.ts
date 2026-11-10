/**
 * The catch-up job for closed sales (app/lib/server/launcher.ts;
 * docs/creator-withdrawal-model.md, Closing the trusted sale): resends the
 * owners' closes that haven't landed, launches every closed sale, pays out
 * the depositors of every live token, and closes the empty tickets whose
 * approval has expired. A close's own follow-up does the same right away;
 * this settles whatever that left unfinished.
 *
 *   npm run settle-sales -- --dry-run
 *   npm run settle-sales -- --run --max-sol 0.5
 *
 * Runs under node, with the server's settings from the environment or
 * .env.local (SOLANA_RPC_URL, BENCH_PAYER_KEYPAIR_PATH, and DATABASE_URL for
 * the pending closes: without the database the job says so, ends not ok, and
 * still does everything it reads from the chain). Prints counts only:
 * no wallet, mint, member or signature. Exit code 0 when everything checked
 * out (dry run) or nothing failed (run), 1 otherwise, 2 for a usage error.
 */
import { createPendingCloses } from "../app/lib/server/close-sale-runtime";
import { serverEnv } from "../app/lib/server/env";
import {
  parseSettleSalesArguments,
  SETTLE_SALES_USAGE,
  settleSales,
  SettleUsageError,
} from "../app/lib/server/launcher";
import { createSettleDependencies } from "../app/lib/server/launcher-runtime";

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
  const report = await settleSales(
    await createSettleDependencies({
      // The owners' signed closes that haven't landed: the pending_closes table.
      pendingCloses: createPendingCloses(),
      print: (line) => console.log(line),
    }),
    parsed.options
  );
  code = report.ok ? 0 : 1;
} catch (error) {
  console.error(`[settle-sales] stopped: ${redacted(error)}`);
}
// The database pool would keep the process alive.
process.exit(code);
