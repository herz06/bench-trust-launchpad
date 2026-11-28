/**
 * Seeds dev members (`dev_<handle>`, onboarded) with dev wallets into a local
 * database, for the pull-key dev page. Idempotent: members that exist stay as
 * they are. Only for a database on this machine, never one with real
 * members: any other is refused before anything is loaded or connected
 * (lib/loopback-database.ts; the second review's H-34). Dev wallets are
 * derived from the dev key, which anyone can read in the repository.
 *
 *   npm run dev:members                                    (local WSL Postgres)
 *   npm run dev:members -- postgres://postgres:postgres@localhost:5433/bench
 *
 * Prints counts only, never a wallet.
 */
import { notLoopbackDatabase } from "./lib/loopback-database";

const DEFAULT_URL = "postgres://postgres:postgres@localhost:5433/bench";

/** Handles from phase 1's dev mocks, with display names. */
const MEMBERS: Array<[handle: string, name: string]> = [
  ["herz0g", "Herzog"],
  ["0xmira", "Mira Okafor"],
  ["lenaonchain", "Lena Fischer"],
  ["jonasbuilds", "Jonas Weber"],
  ["kiko_sol", "Kiko"],
  ["aria_vc", "Aria Chen"],
];

const url = process.argv[2] ?? process.env.DATABASE_URL ?? DEFAULT_URL;
const refused = notLoopbackDatabase(url);
if (refused) {
  console.error(`[dev-members] refused: ${refused}`);
  process.exit(1);
}
// The server modules read their settings lazily, on first use.
Object.assign(process.env, {
  DATABASE_URL: url,
  BENCH_DEV_MOCKS: "1",
  NODE_ENV: "development",
});

const { default: postgres } = await import("postgres");
const { sealDevWallet } = await import("../app/lib/server/dev-wallets.dev");

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  let created = 0;
  for (const [handle, name] of MEMBERS) {
    const xUserId = `dev_${handle}`;
    const wallet = await sealDevWallet(xUserId);
    const rows = await sql`
      insert into users (
        x_user_id, x_handle, x_name, bench_handle, name, email, email_verified_at,
        onboarded_at, wallet_ciphertext, wallet_lookup_hash
      )
      values (
        ${xUserId}, ${handle}, ${name}, ${handle}, ${name}, ${`${handle}@example.com`}, now(),
        now(), ${wallet.walletCiphertext}, ${wallet.walletLookupHash}
      )
      on conflict (x_user_id) do nothing
      returning id`;
    created += rows.length;
  }
  console.log(
    `[dev-members] ${created} created, ${MEMBERS.length - created} already there`
  );
} finally {
  await sql.end();
}
