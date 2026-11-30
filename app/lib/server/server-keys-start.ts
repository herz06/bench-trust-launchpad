import "server-only";
import { sql } from "drizzle-orm";
import { approvalSigner } from "./approval-signer";
import { benchPayer, loadKeypairFile } from "./bench-payer";
import { CLUSTER_GENESIS_HASHES } from "../chain/cluster-genesis";
import { LOOPBACK_HOSTS } from "../chain/rpc-url";
import { db, type Database } from "./db";
import { serverEnv, type Cluster } from "./env";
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

// ---------------------------------------------------------------- which chain

/** How long one try waits for an RPC to say which chain it is. */
export const CLUSTER_WAIT_MS = 5_000;
/** How many tries a process that must know makes before it stops. */
export const CLUSTER_TRIES = 3;
/** The pause between two tries. */
export const CLUSTER_PAUSE_MS = 1_000;

/** Asks an RPC which chain it is. `origin` where the RPC is the browser's, which a provider may open to Bench's site alone. */
export type GenesisReader = (
  url: string,
  options?: { origin?: string }
) => Promise<string>;

/**
 * The genesis hash `url` answers with: one `getGenesisHash` request. It
 * rejects for anything else, and its callers never log why: an error's text
 * can carry the URL, and the server's may hold an API key.
 */
export const readGenesisHash: GenesisReader = async (url, options = {}) => {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.origin ? { origin: options.origin } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getGenesisHash" }),
  });
  if (!response.ok) throw new Error("no answer");
  const answer = (await response.json()) as { result?: unknown };
  if (typeof answer.result !== "string" || answer.result.length < 32)
    throw new Error("no genesis hash");
  return answer.result;
};

/** Whether `url` names an RPC on this machine; false for what isn't a URL. */
function onThisMachine(url: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** One RPC, however its address ends. */
const sameRpc = (a: string, b: string) =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

export type ClusterCheckSettings = {
  NODE_ENV: string;
  SOLANA_CLUSTER: Cluster;
  SOLANA_RPC_URL: string;
  PUBLIC_SOLANA_RPC_URL: string;
  APP_URL: string;
};

/**
 * The check that a process's RPC is the chain its settings name, before it
 * serves or runs (since 2026-11-30, when mainnet became a cluster of the
 * app): the server at start (instrumentation.ts) and each job that reads
 * or writes the chain, before its first step. The cluster's name decides
 * how pulls and large trades leave, which treasury a trade names and where
 * charts come from (env.ts: CLUSTERS), and no signature of Bench's stands
 * behind a member's own trade: a server named devnet on a mainnet RPC
 * would hand browsers the plain way and devnet's treasury.
 *
 * - **localnet** is a chain on this machine: both RPCs must be here, and
 *   nothing is asked. So a process that names no cluster can't run against
 *   a public one.
 * - **mainnet** is never on this machine: a local copy of mainnet runs as
 *   localnet, so that nothing of it goes to mainnet's own services (Jito's
 *   block engines). Its RPC must answer with mainnet's genesis hash.
 * - **devnet** on this machine is a local copy of devnet, as the rehearsals
 *   use, and isn't asked; anywhere else it must answer with devnet's hash.
 *
 * Another chain's hash stops the process (it throws, as a key does), from
 * the server's RPC and, with `browser`, from the browser's too
 * (PUBLIC_SOLANA_RPC_URL, asked as Bench's site would ask it, and plainly
 * where that gets no answer). A server's
 * RPC that doesn't answer in `tries` tries stops it too on mainnet and in
 * production, as the database does (checkDatabaseRoleAtStart): nothing runs
 * unchecked, and the host starts it again. On a dev machine it is one try
 * and one line. The browser's RPC that doesn't answer is one line, never a
 * stop: a provider may answer browsers alone. No line names a URL or an
 * error.
 */
export async function checkClusterAtStart(
  options: {
    settings?: ClusterCheckSettings;
    read?: GenesisReader;
    /** Ask the browser's RPC too: the server does, a job serves no browser. */
    browser?: boolean;
    waitMs?: number;
    tries?: number;
    pauseMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<"checked" | "local" | "unread"> {
  const settings = options.settings ?? serverEnv;
  const read = options.read ?? readGenesisHash;
  const waitMs = options.waitMs ?? CLUSTER_WAIT_MS;
  const cluster = settings.SOLANA_CLUSTER;
  const serverHere = onThisMachine(settings.SOLANA_RPC_URL);
  const browserHere = onThisMachine(settings.PUBLIC_SOLANA_RPC_URL);
  if (cluster === "localnet") {
    if (!serverHere || !browserHere)
      throw new ServerKeyError(
        "SOLANA_CLUSTER is localnet (or isn't set), but an RPC isn't on this machine: name the cluster the RPC is, nothing runs until then"
      );
    return "local";
  }
  if (cluster === "mainnet" && (serverHere || browserHere))
    throw new ServerKeyError(
      "SOLANA_CLUSTER is mainnet, but an RPC is on this machine: a local copy of mainnet runs as localnet, so nothing of it reaches mainnet's own services"
    );
  if (serverHere) return "local";

  const expected: string = CLUSTER_GENESIS_HASHES[cluster];
  const strict = cluster === "mainnet" || settings.NODE_ENV === "production";
  const tries = strict ? Math.max(1, options.tries ?? CLUSTER_TRIES) : 1;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let hash: string | null = null;
  for (let attempt = 1; attempt <= tries && hash === null; attempt++) {
    if (attempt > 1) await sleep(options.pauseMs ?? CLUSTER_PAUSE_MS);
    try {
      hash = await withinTime(read(settings.SOLANA_RPC_URL), waitMs);
    } catch {
      console.error(
        `[start] the RPC couldn't be asked which chain it is (try ${attempt} of ${tries})`
      );
    }
  }
  if (hash === null) {
    if (strict)
      throw new ServerKeyError(
        `The RPC couldn't be asked which chain it is (${tries} tries): nothing runs until it is checked`
      );
    return "unread";
  }
  if (hash !== expected)
    throw new ServerKeyError(
      `SOLANA_CLUSTER is ${cluster}, but the RPC answers for another chain: nothing runs`
    );

  if (
    options.browser &&
    !browserHere &&
    !sameRpc(settings.PUBLIC_SOLANA_RPC_URL, settings.SOLANA_RPC_URL)
  ) {
    let browserHash: string | null = null;
    // Asked as Bench's site would ask it, since a provider may open its
    // browser endpoint to that site alone; then plainly, since a public
    // endpoint may refuse a site it doesn't know (mainnet's own does:
    // 403 with an Origin, checked 2026-11-30).
    for (const origin of [new URL(settings.APP_URL).origin, undefined]) {
      try {
        browserHash = await withinTime(
          read(settings.PUBLIC_SOLANA_RPC_URL, origin ? { origin } : {}),
          waitMs
        );
        break;
      } catch {
        // The other way, or no answer at all.
      }
    }
    if (browserHash === null)
      console.error(
        "[start] the browser's RPC couldn't be asked which chain it is: unchecked"
      );
    if (browserHash !== null && browserHash !== expected)
      throw new ServerKeyError(
        `SOLANA_CLUSTER is ${cluster}, but the browser's RPC (PUBLIC_SOLANA_RPC_URL) answers for another chain: nothing runs`
      );
  }
  return "checked";
}
