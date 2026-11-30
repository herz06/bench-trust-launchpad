/**
 * The dev trigger for token creation (plan step 3, §2.9): connects two
 * fake-Turnkey members, as the Connections page's accept will, then calls the
 * hook (openTokensForConnection), which opens whichever of the two tokens
 * doesn't exist yet.
 *
 *   npm run dev:connect -- <handleA> <handleB>
 *   npm run dev:connect -- --connect-only <handleA> <handleB>
 *
 * Creates `fake_<handle>` members that don't exist yet, with the fake Turnkey
 * organization's wallets, then an accepted invite (A's pending invite to B,
 * or B's to A, is accepted instead) and the connection row. Dev builds only:
 * BENCH_DEV_MOCKS=1 and TURNKEY_FAKE=1, on a local database, since
 * connections are permanent. Token files go where the settings say: the fake
 * storage with PERMANENT_STORAGE_FAKE=1, otherwise Arweave through Turbo.
 *
 * `--connect-only` writes the members and the connection but doesn't call the
 * hook, so the tokens are left for the go-live job (scripts/open-tokens.ts),
 * as for phase-1 members at go-live: rehearsals generate members this way.
 *
 * Prints each member's internal id and what happened to their token, never a
 * wallet or a mint.
 */
import { db } from "../app/lib/server/db";
import { connectDevMembers } from "../app/lib/server/dev-connect.dev";
import { serverEnv } from "../app/lib/server/env";
import { checkClusterAtStart } from "../app/lib/server/server-keys-start";
import { openTokensForConnection } from "../app/lib/server/token-opening";
import { createOpeningDependencies } from "../app/lib/server/token-opening-runtime";

const USAGE =
  "usage: npm run dev:connect -- [--connect-only] <handleA> <handleB>";
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function refuse(message: string): never {
  console.error(`[dev-connect] ${message}`);
  process.exit(2);
}

const args = process.argv.slice(2);
const connectOnly = args.includes("--connect-only");
const handles = args.filter((arg) => arg !== "--connect-only");
if (handles.length !== 2 || handles.some((h) => h.startsWith("-")))
  refuse(USAGE);
if (process.env.NODE_ENV === "production" || !serverEnv.DEV_MOCKS)
  refuse("dev builds only: needs BENCH_DEV_MOCKS=1");
if (!serverEnv.TURNKEY_FAKE)
  refuse("needs the fake Turnkey organization: TURNKEY_FAKE=1");
let host: string;
try {
  host = new URL(serverEnv.DATABASE_URL).hostname;
} catch {
  refuse("DATABASE_URL isn't a URL");
}
if (!LOCAL_HOSTS.has(host))
  refuse("only a local database: connections are permanent");
// That the RPC is the chain SOLANA_CLUSTER names (since 2026-11-30): the
// connection opens tokens, which Bench's payer signs.
await checkClusterAtStart();

let code = 1;
try {
  const { members, connection } = await connectDevMembers(
    handles[0],
    handles[1],
    db
  );
  for (const member of members)
    console.log(
      `[dev-connect] member ${member.id} (${member.xUserId}): ${member.created ? "created" : "already there"}`
    );
  console.log(`[dev-connect] connection: ${connection}`);
  if (connectOnly) {
    console.log(
      "[dev-connect] --connect-only: no token opened; the go-live job (npm run open-tokens) opens them"
    );
    process.exit(0);
  }

  const outcomes = await openTokensForConnection(
    members[0].id,
    members[1].id,
    await createOpeningDependencies()
  );
  outcomes.forEach((outcome, i) =>
    console.log(
      `[dev-connect] token of member ${members[i].id}: ${
        outcome.status === "failed"
          ? `failed (${outcome.kind})`
          : outcome.status
      }`
    )
  );
  code = outcomes.every((o) => o.status !== "failed") ? 0 : 1;
} catch (error) {
  // Names no wallet; the RPC URL stays out (it may carry an API key).
  console.error(
    `[dev-connect] stopped: ${error instanceof Error ? error.name : "error"}${
      error instanceof Error && !/https?:\/\//i.test(error.message)
        ? `: ${error.message}`
        : ""
    }`
  );
}
process.exit(code);
