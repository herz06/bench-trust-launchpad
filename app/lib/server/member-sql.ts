import "server-only";
import { sql } from "drizzle-orm";

/**
 * What statements that name members share (connections.ts, visibility.ts):
 * an id that isn't one never reaches Postgres, a list of ids travels as one
 * parameter, and a statement that fails doesn't take the ids along in its
 * error.
 */

/** users.id is a uuid; anything else names no member (and must not reach Postgres as one). */
export const MEMBER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The ids among `ids` that can name a member, as Postgres spells them (lowercase), each once. */
export function memberIds(ids: Iterable<string>): string[] {
  const found = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && MEMBER_ID.test(id))
      found.add(id.toLowerCase());
  }
  return [...found];
}

/**
 * Member ids as one parameter: Postgres' text form of an array, cast to
 * `uuid[]`. One parameter however many ids there are, and nothing of the
 * driver's is needed to send it. The ids are written into that text without
 * quoting, which is right only for uuids: every caller passes ids that came
 * through `memberIds`, and anything else is refused here once more.
 */
export function idList(ids: readonly string[]) {
  if (!ids.every((id) => MEMBER_ID.test(id)))
    throw new Error("Not a member's id");
  return sql`${`{${ids.join(",")}}`}::uuid[]`;
}

/**
 * Runs one statement. If it fails, the database's error is not passed on:
 * drizzle writes a failed statement's parameters into its message, and in
 * these statements those are members' ids (and a viewer's X account id),
 * which would travel with the error into whatever catches or logs it. Only
 * Postgres' or the driver's short error code is kept, after `what`, the
 * module's name.
 */
export async function readMembers<Rows>(
  what: string,
  statement: () => PromiseLike<Rows>
): Promise<Rows> {
  try {
    return await statement();
  } catch (error) {
    const failed = error as { code?: unknown; cause?: { code?: unknown } };
    const code = failed?.cause?.code ?? failed?.code;
    throw new Error(
      typeof code === "string" && /^[0-9A-Z_]{1,40}$/.test(code)
        ? `${what}: the database could not be read (${code})`
        : `${what}: the database could not be read`
    );
  }
}
