import "server-only";
import { createHmac, hkdfSync } from "node:crypto";
import { mailDayCounts } from "@bench-network/db";
import { and, eq, inArray, lt, ne, sql } from "drizzle-orm";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import {
  MAIL_ADDRESS_SHARES,
  type MailKind,
  type SecurityMailKind,
} from "./mail-kinds";
import type { MailCounter, MailShareVerdict } from "./mailer";

/**
 * Each kind of mail's daily cap, and each security kind's share of it per
 * address, counted in Bench's database for every server together (the
 * verification round's N-06; the follow-up round's 05-2, 02-4, 05-1 and
 * 01-7; the kinds, caps and shares: mail-kinds.ts; the table: migration
 * 0020, `mail_day_counts`).
 *
 * - **A mail is counted before it goes,** and only while its kind's cap for
 *   the day leaves room, and for a security kind its address's share too
 *   (`takeFor`): both are counted up at once, or neither is. A mail that
 *   then isn't sent still counts. So the counts never fall behind what went
 *   out, whatever Resend answers.
 * - **A day is a UTC day by the database's clock:** every server counts
 *   into the same rows, whatever its own clock says.
 * - **Two counts at once can't both take the last room:** the day's rows
 *   are locked while they are counted up, the kind's first, then the
 *   address's, in that order every time, so two counts never wait on each
 *   other.
 * - **No address is stored:** an address's rows hold its keyed hash
 *   (`scope`: "a." and an HMAC-SHA256 of the address, without its case,
 *   under a key of its own derived from WALLET_ENCRYPTION_KEY). Nobody
 *   without the key can find an address from it, or make the row of an
 *   address of their choosing. An address's rows older than a week are
 *   deleted, at most once a day per process; the kinds' own rows ("all")
 *   are kept. Nothing of a mail or its member is stored.
 */

/** Today, UTC, by the database's clock: the same in every statement of one transaction. */
const TODAY = sql`(now() at time zone 'utc')::date`;

/** The row of a kind's day for everyone. */
const ALL = "all";

/** The key an address's scope is made under, from WALLET_ENCRYPTION_KEY (HKDF, as passkey-crypto.ts derives its own). */
export function mailShareKey(
  walletEncryptionKey: string = serverEnv.WALLET_ENCRYPTION_KEY
): Buffer {
  if (!walletEncryptionKey) throw new Error("WALLET_ENCRYPTION_KEY is not set");
  return Buffer.from(
    hkdfSync(
      "sha256",
      Buffer.from(walletEncryptionKey, "base64"),
      Buffer.alloc(0),
      "bench-mail-share-v1",
      32
    )
  );
}

/** The scope an address's share is counted under (see above): the same for an address in any case, with spaces around it or not. */
export function addressScope(address: string, key: Buffer): string {
  return `a.${createHmac("sha256", key)
    .update(address.trim().toLowerCase(), "utf8")
    .digest("base64url")}`;
}

/** Deletes the addresses' rows older than a week, once a day at most; never throws. */
function pruner(database: Database) {
  let lastDay = "";
  return async () => {
    const day = new Date().toISOString().slice(0, 10);
    if (day === lastDay) return;
    lastDay = day;
    try {
      await database
        .delete(mailDayCounts)
        .where(
          and(
            ne(mailDayCounts.scope, ALL),
            lt(mailDayCounts.day, sql`${TODAY} - 7`)
          )
        );
    } catch {
      // Tried again tomorrow: old rows only take room.
    }
  };
}

/**
 * Counts against `caps`, and each security kind's share per address
 * (`shares`), in `database` (see above). `key`: what an address's scope is
 * made under (`mailShareKey` of this server's settings by default, made on
 * first use).
 */
export function createMailCaps(
  caps: Readonly<Record<MailKind, number>>,
  database: Database = db,
  options: {
    shares?: Readonly<Record<SecurityMailKind, number>>;
    key?: () => Buffer;
  } = {}
): MailCounter {
  const shares = options.shares ?? MAIL_ADDRESS_SHARES;
  let key: Buffer | undefined;
  const scopeOf = (address: string) =>
    addressScope(address, (key ??= (options.key ?? mailShareKey)()));
  const prune = pruner(database);
  const rowOf = (kind: MailKind, scope: string) =>
    and(
      eq(mailDayCounts.day, TODAY),
      eq(mailDayCounts.kind, kind),
      eq(mailDayCounts.scope, scope)
    );
  return {
    async take(kind, count) {
      const cap = caps[kind];
      if (count <= 0 || !(cap > 0)) return 0;
      return database.transaction(async (tx) => {
        await tx
          .insert(mailDayCounts)
          .values({ day: TODAY, kind, scope: ALL, sent: 0 })
          .onConflictDoNothing();
        const [row] = await tx
          .select({ sent: mailDayCounts.sent })
          .from(mailDayCounts)
          .where(rowOf(kind, ALL))
          .for("update");
        const room = Math.max(0, cap - (row?.sent ?? cap));
        const taken = Math.min(count, room);
        if (taken > 0)
          await tx
            .update(mailDayCounts)
            .set({ sent: sql`${mailDayCounts.sent} + ${taken}` })
            .where(rowOf(kind, ALL));
        return taken;
      });
    },

    async takeFor(kind, to) {
      const cap = caps[kind];
      if (!(cap > 0)) return "cap";
      const share = shares[kind];
      if (!(share > 0)) return "share";
      const scope = scopeOf(to);
      const verdict = await database.transaction(
        async (tx): Promise<MailShareVerdict> => {
          // The kind's day first: once it is used up, no address's row is
          // even written.
          await tx
            .insert(mailDayCounts)
            .values({ day: TODAY, kind, scope: ALL, sent: 0 })
            .onConflictDoNothing();
          const [all] = await tx
            .select({ sent: mailDayCounts.sent })
            .from(mailDayCounts)
            .where(rowOf(kind, ALL))
            .for("update");
          if ((all?.sent ?? cap) >= cap) return "cap";
          await tx
            .insert(mailDayCounts)
            .values({ day: TODAY, kind, scope, sent: 0 })
            .onConflictDoNothing();
          const [own] = await tx
            .select({ sent: mailDayCounts.sent })
            .from(mailDayCounts)
            .where(rowOf(kind, scope))
            .for("update");
          if ((own?.sent ?? share) >= share) return "share";
          await tx
            .update(mailDayCounts)
            .set({ sent: sql`${mailDayCounts.sent} + 1` })
            .where(
              and(
                eq(mailDayCounts.day, TODAY),
                eq(mailDayCounts.kind, kind),
                inArray(mailDayCounts.scope, [ALL, scope])
              )
            );
          return "ok";
        }
      );
      void prune();
      return verdict;
    },
  };
}
