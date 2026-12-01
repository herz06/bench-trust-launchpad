import "server-only";
import { connections, tokenFiles, users } from "@bench-network/db";
import {
  asc,
  count,
  eq,
  exists,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { db, type Database } from "./db";
import type { StoredTokenFile, TokenFileStore } from "./token-files";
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
 * - Token files uploaded ahead (token-files.ts) are kept by number alone
 *   (`databaseTokenFiles`); `memberTokenNumber` and `finishedMemberNumbers`
 *   give numbers, never wallets.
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
 * Every member with at least one connection, by token number, with that
 * number: for the scheduled catch-up, which reads the numbers' records to
 * see who has no token yet (open-tokens-job.ts). Ids and numbers only,
 * never a wallet; kept in memory by the job, never printed.
 */
export async function connectedMembers(
  database: Database = db
): Promise<{ id: string; tokenNumber: number }[]> {
  return database
    .select({ id: users.id, tokenNumber: users.tokenNumber })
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

/**
 * Every member who has finished signing up, by token number: numbers only.
 * `open-tokens --prepare-files` uploads the files of those whose token
 * doesn't exist yet (open-tokens-job.ts).
 */
export async function finishedMemberNumbers(
  database: Database = db
): Promise<number[]> {
  const rows = await database
    .select({ tokenNumber: users.tokenNumber })
    .from(users)
    .where(isNotNull(users.onboardedAt))
    .orderBy(asc(users.tokenNumber));
  return rows.map((row) => row.tokenNumber);
}

/** A member's token number (users.token_number), or null for no such member: their row's number alone. */
export async function memberTokenNumber(
  memberId: string,
  database: Database = db
): Promise<number | null> {
  if (!MEMBER_ID.test(memberId)) return null;
  const [row] = await database
    .select({ tokenNumber: users.tokenNumber })
    .from(users)
    .where(eq(users.id, memberId))
    .limit(1);
  return row?.tokenNumber ?? null;
}

/** `token_files` (migration 0015) as token-files.ts keeps links: read, inserted and replaced, never deleted. */
export function databaseTokenFiles(database: Database = db): TokenFileStore {
  return {
    async find(number) {
      const [row] = await database
        .select({
          uri: tokenFiles.uri,
          contentSha256: tokenFiles.contentSha256,
          storageKind: tokenFiles.storageKind,
        })
        .from(tokenFiles)
        .where(eq(tokenFiles.tokenNumber, number))
        .limit(1);
      if (!row) return null;
      // The table's CHECK allows no other kind; anything else isn't a file of ours.
      if (row.storageKind !== "arweave" && row.storageKind !== "fake")
        return null;
      const file: StoredTokenFile = {
        uri: row.uri,
        contentSha256: row.contentSha256,
        storageKind: row.storageKind,
      };
      return file;
    },
    async save(number, file, uploadedAt) {
      await database
        .insert(tokenFiles)
        .values({ tokenNumber: number, ...file, uploadedAt })
        .onConflictDoUpdate({
          target: tokenFiles.tokenNumber,
          set: {
            uri: sql`excluded.uri`,
            contentSha256: sql`excluded.content_sha256`,
            storageKind: sql`excluded.storage_kind`,
            uploadedAt: sql`excluded.uploaded_at`,
          },
        });
    },
  };
}
