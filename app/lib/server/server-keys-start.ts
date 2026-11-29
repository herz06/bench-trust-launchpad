import "server-only";
import { sql } from "drizzle-orm";
import { approvalSigner } from "./approval-signer";
import { benchPayer, loadKeypairFile } from "./bench-payer";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { checkServerKeysAtStart, ServerKeyError } from "./server-keys";

/**
 * The server's check of its keys at start (instrumentation.ts, Next's
 * `register()`, before the first request; server-keys.ts says why): the
 * keys it will sign with, loaded by their own loaders, so a key that
 * passes here is the one each route gets (the approval key's loader keeps
 * it on `globalThis`), and the uploader's key where one is set, which may
 * be neither of them (the verification round's N-25). Throws, which stops
 * the server, for what server-keys.ts refuses. One line in the log, which
 * names roles, never a key.
 */
export async function checkKeysAtServerStart(): Promise<void> {
  const keys = await checkServerKeysAtStart(
    {
      NODE_ENV: serverEnv.NODE_ENV,
      BENCH_PAYER_KEYPAIR_PATH: serverEnv.BENCH_PAYER_KEYPAIR_PATH,
      APPROVAL_SIGNER_KEYPAIR_PATH: serverEnv.APPROVAL_SIGNER_KEYPAIR_PATH,
      METADATA_UPLOADER_KEYPAIR_PATH: serverEnv.METADATA_UPLOADER_KEYPAIR_PATH,
    },
    {
      payer: benchPayer,
      approval: approvalSigner,
      // Its address only: the key itself goes to the upload worker alone.
      uploader: async () =>
        (await loadKeypairFile(serverEnv.METADATA_UPLOADER_KEYPAIR_PATH))
          .address,
    }
  );
  console.info(
    `[server-keys] ${keys.payer ? "bench_payer" : "no bench_payer"}, ${keys.approval ? "the approval key" : "no approval key"} and ${keys.uploader ? "the uploader key" : "no uploader key"} loaded; bench_payer and the approval key each sign only once the program's settings on the chain name it`
  );
}

// ---------------------------------------------------------------- the database's role

/** What the server's database connection is allowed, as Postgres says. */
export type DatabaseRole = {
  /** A superuser passes every grant and trigger. */
  superuser: boolean;
  /** The owner of `users` (or a member of it) may switch its triggers off. */
  ownsUsers: boolean;
  /** The app's own role (migration 0007), whose grants hold the rules. */
  inBenchApp: boolean;
};

/**
 * What is wrong with the role the server connects as, for production (the
 * verification round's N-25; docs/connections-and-approvals.md, section 3,
 * item 1, Two database URLs): the app connects as a member of `bench_app`,
 * never as the tables' owner or a superuser, who could switch off the
 * triggers that hold a member's identity and wallet (migration 0018).
 */
export function databaseRoleProblems(role: DatabaseRole): string[] {
  const problems: string[] = [];
  if (role.superuser) problems.push("is a superuser");
  if (role.ownsUsers) problems.push("owns the tables (users)");
  if (!role.inBenchApp) problems.push("isn't a member of bench_app");
  return problems;
}

/** Postgres's word on the connection's role (`DatabaseRole`). */
export async function readDatabaseRole(
  database: Database = db
): Promise<DatabaseRole> {
  const rows = await database.execute<{
    superuser: boolean;
    owns_users: boolean;
    in_bench_app: boolean;
  }>(sql`
    select
      r.rolsuper as superuser,
      coalesce(
        (select pg_has_role(current_user, t.tableowner, 'MEMBER')
           from pg_tables t
          where t.schemaname = current_schema() and t.tablename = 'users'),
        false
      ) as owns_users,
      exists (select 1 from pg_roles where rolname = 'bench_app')
        and pg_has_role(current_user, 'bench_app', 'MEMBER') as in_bench_app
    from pg_roles r
    where r.rolname = current_user`);
  const [row] = rows as unknown as {
    superuser: boolean;
    owns_users: boolean;
    in_bench_app: boolean;
  }[];
  if (!row) throw new Error("The connection's role isn't listed");
  return {
    superuser: row.superuser,
    ownsUsers: row.owns_users,
    inBenchApp: row.in_bench_app,
  };
}

/** How long one try waits for the database's answer. */
export const DATABASE_ROLE_WAIT_MS = 5_000;
/** How many tries a production process makes before it stops (the follow-up round's 04-14). */
export const DATABASE_ROLE_TRIES = 3;
/** The pause between two tries. */
export const DATABASE_ROLE_PAUSE_MS = 1_000;

/** `promise`, or a rejection once `ms` have passed; the timer never holds the process. */
async function withinTime<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The check of its database role a production process makes before it
 * serves or runs: the server at start (instrumentation.ts), and the settle
 * job before its first step (launcher-runtime.ts: createSettleDependencies).
 * A role refused (`databaseRoleProblems`) stops it, as a key does. So does
 * a database that doesn't answer in `tries` tries of `waitMs` each (the
 * follow-up round's 04-14): the check never skips itself, so no process
 * serves or runs with its role unchecked, and the host starts it again.
 * Each try that fails is one line, naming no URL or error. Elsewhere it
 * isn't made.
 */
export async function checkDatabaseRoleAtStart(
  settings: { NODE_ENV: string } = serverEnv,
  read: () => Promise<DatabaseRole> = () => readDatabaseRole(),
  waitMs: number = DATABASE_ROLE_WAIT_MS,
  retry: {
    tries?: number;
    pauseMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<"checked" | "skipped"> {
  if (settings.NODE_ENV !== "production") return "skipped";
  const tries = Math.max(1, retry.tries ?? DATABASE_ROLE_TRIES);
  const sleep =
    retry.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let role: DatabaseRole | null = null;
  for (let attempt = 1; attempt <= tries && !role; attempt++) {
    if (attempt > 1) await sleep(retry.pauseMs ?? DATABASE_ROLE_PAUSE_MS);
    try {
      role = await withinTime(read(), waitMs);
    } catch {
      console.error(
        `[start] the database's role couldn't be read (try ${attempt} of ${tries})`
      );
    }
  }
  if (!role)
    throw new ServerKeyError(
      `The database connection's role couldn't be read (${tries} tries): nothing runs until it is checked`
    );
  const problems = databaseRoleProblems(role);
  if (problems.length > 0)
    throw new ServerKeyError(
      `The database connection's role is refused: it ${problems.join(", ")}`
    );
  return "checked";
}
