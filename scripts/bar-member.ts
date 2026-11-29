/**
 * Bars a member, or lifts the bar: admin only (decided 2026-11-27; the second
 * review's H-02; app/lib/server/member-bar.ts).
 *
 *   npm run bar-member -- bar <member id> [--dry-run]
 *   npm run bar-member -- lift <member id>
 *
 * A bar: the member can't sign in, their Bench sessions and open sign-in
 * steps are deleted, and their signing sessions at Turnkey are deleted with
 * the parent organization's key where Turnkey lets that key do so; the
 * output says whether it did, and if not, how many are left and when the
 * last one ends. `--dry-run` reads and counts, and changes nothing, at
 * Bench or at Turnkey. Lifting lets the member sign in again, afresh: a
 * Bench session or sign-in step written in the moment of the bar is deleted.
 *
 * Runs under node with the server's settings from the environment or
 * .env.local: DATABASE_URL (a role that may update members and delete their
 * sessions: the app's does), WALLET_ENCRYPTION_KEY, and Turnkey's settings
 * (the fake organization's sessions live in the dev server's memory, so
 * there it asks no Turnkey). Prints the member's internal id and counts,
 * never a wallet, a sub-organization, a key or an X account. Exit code 0
 * when done (a Turnkey that refused the deletion included: the output says
 * so), 1 on a failure, 2 for a usage error.
 */
import { db } from "../app/lib/server/db";
import { serverEnv } from "../app/lib/server/env";
import { checkDatabaseRoleAtStart } from "../app/lib/server/server-keys-start";
import {
  barMember,
  barReport,
  liftBar,
  NoSuchMemberError,
} from "../app/lib/server/member-bar";
import { turnkeyServer } from "../app/lib/server/turnkey-server";

const USAGE =
  "Usage: npm run bar-member -- bar <member id> [--dry-run] | lift <member id>";

/** An error's kind and text, without the database's or Turnkey's secrets: no URL, no key. */
function redacted(error: unknown): string {
  let text =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  try {
    for (const secret of [serverEnv.DATABASE_URL, serverEnv.SOLANA_RPC_URL])
      if (secret) text = text.split(secret).join("[redacted]");
  } catch {
    // Settings that don't parse name no secret either.
  }
  return text
    .replace(/postgres(ql)?:\/\/\S+/gi, "[database URL]")
    .replace(/(api[-_]?key=)[^&\s"']+/gi, "$1[redacted]")
    .slice(0, 300);
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, memberId, ...flags] = argv;
  const dryRun = flags.includes("--dry-run");
  if (
    !memberId ||
    !["bar", "lift"].includes(command ?? "") ||
    flags.some((flag) => flag !== "--dry-run") ||
    (command === "lift" && dryRun)
  ) {
    console.error(USAGE);
    return 2;
  }
  try {
    // The database connection's role first, as the server checks it (the
    // follow-up round's 04-14): in production nothing runs until it is read.
    await checkDatabaseRoleAtStart();
    if (command === "lift") {
      const lifted = await liftBar(db, memberId);
      console.log(
        lifted.wasBarred
          ? `[bar] ${lifted.memberId}: the bar is lifted; the member can sign in again (Bench sessions ended: ${lifted.benchSessionsEnded}; sign-in steps ended: ${lifted.signInStepsEnded})`
          : `[bar] ${lifted.memberId}: wasn't barred; nothing changed`
      );
      return 0;
    }
    const turnkey =
      process.env.NODE_ENV !== "production" && serverEnv.TURNKEY_FAKE
        ? null
        : (await turnkeyServer("job")).api;
    const result = await barMember(
      { database: db, turnkey, now: () => new Date() },
      memberId,
      { dryRun }
    );
    for (const line of barReport(result, dryRun)) console.log(line);
    return 0;
  } catch (error) {
    if (error instanceof NoSuchMemberError) {
      console.error(`[bar] ${memberId.slice(0, 36)}: no member has that id`);
      return 1;
    }
    console.error(`[bar] stopped: ${redacted(error)}`);
    return 1;
  }
}

const code = await main(process.argv.slice(2));
// The database pool would keep the process alive.
process.exit(code);
