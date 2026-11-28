import "server-only";
import { passkeys } from "@bench-network/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { PasskeyTransport } from "../passkeys/wire";
import type { Database } from "./db";
import type { Transaction } from "./onboarding";
import { openPasskeyKey, sealPasskeyKey } from "./passkey-crypto";
import {
  effectivePasskeys,
  settlement,
  type PasskeyRow,
  type PasskeyState,
} from "./passkey-rules";
import { endMemberSessions } from "./session";

/**
 * A member's sign-in passkey in Bench's database (migration 0014; one per
 * member since 0019). Every change goes through `lockedPasskeys`: one
 * member's passkeys change one step at a time, and a replacement whose date
 * has passed is written down first, so what is stored is what counts
 * (passkey-rules.ts). Writing it down also ends the member's Bench
 * sessions, for good (session.ts: endMemberSessions): the passkey that
 * opened them is replaced.
 *
 * Rows are never deleted (the database refuses it); a passkey ends by its
 * state. Its key is stored sealed (passkey-crypto.ts) and opened here only
 * when a signature is checked or the member's own browser asks for it.
 */

export type StoredPasskey = PasskeyRow & {
  userId: string;
  keyCiphertext: string;
  transports: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
};

function toStored(row: typeof passkeys.$inferSelect): StoredPasskey {
  return {
    id: row.id,
    userId: row.userId,
    credentialId: row.credentialId,
    keyCiphertext: row.keyCiphertext,
    transports: row.transports,
    state: row.state as PasskeyState,
    activatesAt: row.activatesAt,
    announcedAt: row.announcedAt,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

/**
 * The member's lock for the transaction: every change of their passkeys,
 * and every count of their lost-passkey codes, holds it. Taken after a
 * sign-in step's row, never before one.
 */
export async function lockMember(
  tx: Transaction,
  userId: string
): Promise<void> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`passkeys:${userId}`}, 0))`
  );
}

/**
 * Locks the member's passkeys for the transaction, writes down a matured
 * replacement, and returns every row (ended ones too: "never had a passkey"
 * looks at all of them).
 */
export async function lockedPasskeys(
  tx: Transaction,
  userId: string,
  now: Date
): Promise<StoredPasskey[]> {
  await lockMember(tx, userId);
  const rows = (
    await tx.select().from(passkeys).where(eq(passkeys.userId, userId))
  ).map(toStored);
  const settle = settlement(rows, now);
  if (!settle) return rows;
  // The one before first: a member has one active passkey at a time.
  if (settle.replace.length > 0)
    await tx
      .update(passkeys)
      .set({ state: "replaced", endedAt: now })
      .where(inArray(passkeys.id, settle.replace));
  await tx
    .update(passkeys)
    .set({ state: "active" })
    .where(eq(passkeys.id, settle.activate));
  // The passkey that opened the member's sessions doesn't count any more.
  await endMemberSessions(tx, userId);
  return rows.map((row) =>
    row.id === settle.activate
      ? { ...row, state: "active" as const }
      : settle.replace.includes(row.id)
        ? { ...row, state: "replaced" as const }
        : row
  );
}

/** The usable passkeys, the waiting replacement and their keys, from locked rows. */
export function effective(rows: readonly StoredPasskey[], now: Date) {
  return effectivePasskeys(rows, now);
}

/** A passkey's compressed key, opened from its row. */
export function publicKeyOf(row: StoredPasskey): Uint8Array {
  return openPasskeyKey(row.userId, row.credentialId, row.keyCiphertext);
}

/** Thrown when a new passkey's credential id is already some passkey's. */
export class CredentialTakenError extends Error {
  constructor() {
    super("That passkey is already registered");
    this.name = "CredentialTakenError";
  }
}

/** Adds a passkey: in use at once, or waiting for `activatesAt` (a replacement). */
export async function insertPasskey(
  tx: Transaction,
  input: {
    userId: string;
    credentialId: string;
    publicKey: Uint8Array;
    transports: readonly PasskeyTransport[];
    activatesAt: Date | null;
    createdAt: Date;
  }
): Promise<StoredPasskey> {
  const inserted = await tx
    .insert(passkeys)
    .values({
      userId: input.userId,
      credentialId: input.credentialId,
      keyCiphertext: sealPasskeyKey(
        input.userId,
        input.credentialId,
        input.publicKey
      ),
      transports: [...input.transports],
      state: input.activatesAt ? "pending" : "active",
      activatesAt: input.activatesAt,
      createdAt: input.createdAt,
    })
    .onConflictDoNothing({ target: passkeys.credentialId })
    .returning();
  if (inserted.length === 0) throw new CredentialTakenError();
  return toStored(inserted[0]);
}

export async function markUsed(
  tx: Transaction,
  id: string,
  now: Date
): Promise<void> {
  await tx
    .update(passkeys)
    .set({ lastUsedAt: now })
    .where(and(eq(passkeys.id, id), eq(passkeys.state, "active")));
}

/**
 * Marks a replacement announced once the mail that warns of it went out:
 * from then on it waits, and takes effect at its date. False if it no
 * longer waits (another request replaced it meanwhile).
 */
export async function announcePasskey(
  tx: Transaction,
  id: string,
  now: Date
): Promise<boolean> {
  const announced = await tx
    .update(passkeys)
    .set({ announcedAt: now })
    .where(
      and(
        eq(passkeys.id, id),
        eq(passkeys.state, "pending"),
        isNull(passkeys.announcedAt)
      )
    )
    .returning({ id: passkeys.id });
  return announced.length === 1;
}

/**
 * The member's replacement row, announced or not: a new request cancels it,
 * since one may wait at a time. Only an announced one counts otherwise.
 */
export function pendingRow(
  rows: readonly StoredPasskey[]
): StoredPasskey | null {
  return rows.find((row) => row.state === "pending") ?? null;
}

/** Stops a waiting replacement: it ends as cancelled. */
export async function cancelReplacement(
  tx: Transaction,
  id: string,
  now: Date
): Promise<void> {
  await tx
    .update(passkeys)
    .set({ state: "cancelled", endedAt: now })
    .where(and(eq(passkeys.id, id), eq(passkeys.state, "pending")));
}

/**
 * The passkey with this credential id, of any member and in any state;
 * null if none. Read in a transaction or plainly: nothing is locked.
 */
export async function passkeyByCredential(
  tx: Pick<Database, "select">,
  credentialId: string
): Promise<StoredPasskey | null> {
  const [row] = await tx
    .select()
    .from(passkeys)
    .where(eq(passkeys.credentialId, credentialId))
    .limit(1);
  return row ? toStored(row) : null;
}
