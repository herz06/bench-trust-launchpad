import "server-only";
import { connections, users } from "@bench-network/db";
import { asc, count, eq, exists, isNull, or } from "drizzle-orm";
import { db, type Database } from "./db";
import type { LoadMemberResult } from "./token-opening";
import { openWallet } from "./wallet-crypto";

/**
 * The database side of opening tokens (docs/connections-and-approvals.md §3–4):
 *
 * - One member row in, one token out: `loadMemberForOpening` reads a member's
 *   id, X account id, token number and wallet ciphertext from a single row,
 *   and the wallet comes from decrypting that row (its ciphertext opens only
 *   with that member's X account id). Nothing here lists or joins wallets and
 *   numbers.
 * - `connectedMemberIds` lists ids only, in token-number order: the go-live
 *   job creates tokens in that order, so creation times say nothing about who
 *   is who.
 *
 * Callers keep what `loadMemberForOpening` returns in memory: never logged,
 * stored next to the member, or sent to a browser.
 */

/** users.id is a uuid; anything else names no member (and must not reach Postgres as one). */
const MEMBER_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether one of the member's connections exists (a row where they're either side). */
const connectedTo = (memberId: string | typeof users.id) =>
  or(eq(connections.userAId, memberId), eq(connections.userBId, memberId));

/**
 * The member a token is opened for, from one row: id, X account id, token
 * number and the wallet decrypted from that row's ciphertext. Not found for an
 * unknown or malformed id; no-wallet when the ciphertext is empty. Throws if
 * the ciphertext doesn't open (the error names no wallet).
 */
export async function loadMemberForOpening(
  memberId: string,
  database: Database = db
): Promise<LoadMemberResult> {
  if (!MEMBER_ID.test(memberId)) return { kind: "not-found" };
  const [row] = await database
    .select({
      id: users.id,
      xUserId: users.xUserId,
      tokenNumber: users.tokenNumber,
      walletCiphertext: users.walletCiphertext,
    })
    .from(users)
    .where(eq(users.id, memberId))
    .limit(1);
  if (!row) return { kind: "not-found" };
  if (!row.walletCiphertext) return { kind: "no-wallet" };
  return {
    kind: "member",
    member: {
      id: row.id,
      xUserId: row.xUserId,
      tokenNumber: row.tokenNumber,
      wallet: openWallet(row.xUserId, row.walletCiphertext),
    },
  };
}

/** Whether the member has at least one connection. */
export async function memberHasConnection(
  memberId: string,
  database: Database = db
): Promise<boolean> {
  if (!MEMBER_ID.test(memberId)) return false;
  const [row] = await database
    .select({ userAId: connections.userAId })
    .from(connections)
    .where(connectedTo(memberId))
    .limit(1);
  return Boolean(row);
}

/**
 * Every member with at least one connection, by token number: ids only, each
 * once. The go-live job and the catch-up run go through them in this order.
 */
export async function connectedMemberIds(
  database: Database = db
): Promise<string[]> {
  const rows = await database
    .select({ id: users.id })
    .from(users)
    .where(
      exists(
        database
          .select({ userAId: connections.userAId })
          .from(connections)
          .where(connectedTo(users.id))
      )
    )
    .orderBy(asc(users.tokenNumber));
  return rows.map((row) => row.id);
}

/**
 * Members without a wallet, connected or not (docs §3.3: every phase-1 member
 * has one, and the go-live job stops first if any hasn't).
 */
export async function countMembersWithoutWallet(
  database: Database = db
): Promise<number> {
  const [row] = await database
    .select({ count: count() })
    .from(users)
    .where(or(isNull(users.walletCiphertext), eq(users.walletCiphertext, "")));
  return Number(row?.count ?? 0);
}
