import "server-only";
import { sql } from "drizzle-orm";
import { db, type Database } from "./db";

/**
 * The database's clock (the verification round's N-19): what every date of
 * the passkey flows, an address's confirmation and its undo comes from in
 * production, read once per flow, so that a server whose own clock is off
 * moves no replacement's 7 days, no hold of a new address, and no code's
 * minutes. Tests pass a fake clock in its place. Inside a transaction,
 * read it through that transaction: a second connection from the pool,
 * while this one is held, could wait for a connection that never comes.
 */
export async function databaseNow(
  database: Pick<Database, "execute"> = db
): Promise<Date> {
  const rows = await database.execute<{ ms: string }>(
    sql`select (extract(epoch from clock_timestamp()) * 1000)::bigint::text as ms`
  );
  const ms = Number(rows[0]?.ms);
  if (!Number.isFinite(ms))
    throw new Error("the database's clock can't be read");
  return new Date(ms);
}
