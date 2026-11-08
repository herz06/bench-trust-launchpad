/**
 * Read-only check that a database is phase 1's before phase 2 migrates it
 * (docs/connections-and-approvals.md, Transition). Drizzle records every migration it applied
 * in drizzle.__drizzle_migrations with the file's SHA-256 and its journal timestamp. The
 * target passes only if phase 1's six migrations are all there, and every recorded migration
 * is one of ours, in order, with the same hash and timestamp. It prints counts and migration
 * names only, never member data.
 *
 * Run with the database owner's URL, right before migrate.ts:
 *   DATABASE_URL=... bun src/preflight.ts
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

/** 0000_root to 0005_wallet_claims: what phase 1's live database has applied. */
export const PHASE_1_MIGRATION_COUNT = 6;

export const MIGRATIONS_FOLDER = fileURLToPath(new URL("../migrations", import.meta.url));

export type MigrationFile = { tag: string; when: number; hash: string };
export type RecordedMigration = { hash: string; createdAt: number };

type Journal = { entries: Array<{ tag: string; when: number }> };

/** Our migration files, hashed the way drizzle's migrator hashes them. */
export function readMigrationFiles(folder = MIGRATIONS_FOLDER): MigrationFile[] {
  const journal = JSON.parse(readFileSync(`${folder}/meta/_journal.json`, "utf8")) as Journal;
  return journal.entries.map(({ tag, when }) => ({
    tag,
    when,
    hash: createHash("sha256").update(readFileSync(`${folder}/${tag}.sql`).toString()).digest("hex"),
  }));
}

/** Problems with what a database recorded, compared with our files. Empty means it matches. */
export function compareMigrations(files: MigrationFile[], recorded: RecordedMigration[]): string[] {
  const problems: string[] = [];
  if (recorded.length < PHASE_1_MIGRATION_COUNT) {
    problems.push(
      `the database recorded ${recorded.length} migrations; phase 1's database has ${PHASE_1_MIGRATION_COUNT}`,
    );
  }
  recorded.forEach((row, index) => {
    const file = files[index];
    if (!file) {
      problems.push(`migration ${index + 1} in the database has no file here`);
    } else if (row.hash !== file.hash || row.createdAt !== file.when) {
      problems.push(`migration ${index + 1} in the database is not ${file.tag}`);
    }
  });
  return problems;
}

export type PreflightReport = {
  ok: boolean;
  problems: string[];
  /** Tags of the recorded migrations, in order. */
  applied: string[];
  /** Tags migrate.ts would apply next. */
  pending: string[];
  /** Counts only, so a person can recognize the database. Absent when the tables aren't there. */
  counts?: { members: number; membersWithoutWallet: number; connections: number; pendingInvites: number };
};

/** Runs the check against a database. Reads only. */
export async function preflight(databaseUrl: string, folder = MIGRATIONS_FOLDER): Promise<PreflightReport> {
  const files = readMigrationFiles(folder);
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    const [{ table }] = await sql<[{ table: string | null }]>`
      select to_regclass('drizzle.__drizzle_migrations')::text as table`;
    if (!table) {
      return {
        ok: false,
        problems: ["no drizzle migrations table: this is not phase 1's database"],
        applied: [],
        pending: files.map((file) => file.tag),
      };
    }
    const rows = await sql<Array<{ hash: string; created_at: string }>>`
      select hash, created_at from drizzle.__drizzle_migrations order by created_at, id`;
    const recorded = rows.map((row) => ({ hash: row.hash, createdAt: Number(row.created_at) }));
    const problems = compareMigrations(files, recorded);

    const [counts] = await sql<
      [{ members: string; without_wallet: string; connections: string; pending_invites: string }]
    >`
      select
        (select count(*) from users) as members,
        (select count(*) from users where wallet_ciphertext is null) as without_wallet,
        (select count(*) from connections) as connections,
        (select count(*) from connection_requests where status = 'pending') as pending_invites`;

    return {
      ok: problems.length === 0,
      problems,
      applied: files.slice(0, recorded.length).map((file) => file.tag),
      pending: files.slice(recorded.length).map((file) => file.tag),
      counts: {
        members: Number(counts.members),
        membersWithoutWallet: Number(counts.without_wallet),
        connections: Number(counts.connections),
        pendingInvites: Number(counts.pending_invites),
      },
    };
  } finally {
    await sql.end();
  }
}

if (import.meta.main) {
  const { env } = await import("./env.ts");
  const report = await preflight(env.DATABASE_URL);
  console.log(`[preflight] migrations recorded: ${report.applied.length}`);
  if (report.counts) {
    const c = report.counts;
    console.log(
      `[preflight] members: ${c.members} (without a wallet: ${c.membersWithoutWallet}), ` +
        `connections: ${c.connections}, pending invites: ${c.pendingInvites}`,
    );
  }
  if (!report.ok) {
    for (const problem of report.problems) console.error(`[preflight] ${problem}`);
    console.error("[preflight] stopped: not phase 1's database, nothing was changed");
    process.exit(1);
  }
  console.log(`[preflight] phase 1's database; to apply: ${report.pending.join(", ") || "nothing"}`);
}
