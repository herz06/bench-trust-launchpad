import "server-only";
import { users, walletClaims } from "@bench-network/db";
import { eq, gte, sql } from "drizzle-orm";
import {
  TRIAL_TOKEN_NUMBER_MAX,
  TRIAL_TOKEN_NUMBER_MIN,
} from "../trial-tokens";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { provisionWallet, type WalletClient } from "./turnkey-wallet";
import type { SealedWallet } from "./wallet-crypto";
import type { XIdentity } from "./x-oauth";

/**
 * Sign-in with X (phase 1's signup.ts). Phase 2 opens sign-up to every X
 * account (docs/connections-and-approvals.md §3.7): the invite check moves from
 * sign-up to network access, so there is no `no_invite` result and no access
 * request. Every new member gets a wallet and a token number, as in phase 1.
 *
 * One exception to the numbering (docs/docs-index.md, step 19): Bench's own
 * test accounts for the trial launch, listed by X account id in
 * TRIAL_X_USER_IDS, get the next free number of the trial range
 * (../trial-tokens.ts) at their first sign-in. A number never changes, so an
 * account that signed in before it was listed keeps the member's number it
 * got then. Members' numbering isn't touched by any of it: the identity
 * column's sequence doesn't move for a number given here.
 */

export type SignInResult = { userId: string; isNewUser: boolean };

/**
 * Lets only one sign-in create a wallet at a time, so two at once can't both find no
 * wallet and create one each. A claim left by a crashed sign-in expires after 2 minutes.
 */
async function claimWalletCreation(database: Database, xUserId: string) {
  const claimed = await database
    .insert(walletClaims)
    .values({ xUserId })
    .onConflictDoUpdate({
      target: walletClaims.xUserId,
      set: { claimedAt: new Date() },
      where: sql`${walletClaims.claimedAt} < now() - interval '2 minutes'`,
    })
    .returning({ xUserId: walletClaims.xUserId });
  return claimed.length > 0;
}

/**
 * Talks to Turnkey before the transaction starts, so a slow response doesn't hold a
 * database connection. Returns nothing when no wallet is needed or another sign-in
 * is creating it.
 *
 * New members can't join without a wallet, so a failure stops the sign-up and they
 * can retry. Members without one get it at sign-in, but a failure must not lock them out.
 */
async function walletForSignIn(
  database: Database,
  client: WalletClient,
  identity: XIdentity
): Promise<SealedWallet | undefined> {
  const [existing] = await database
    .select({ walletCiphertext: users.walletCiphertext })
    .from(users)
    .where(eq(users.xUserId, identity.xUserId))
    .limit(1);
  if (existing?.walletCiphertext) return undefined;
  if (!(await claimWalletCreation(database, identity.xUserId)))
    return undefined;

  try {
    return await provisionWallet(client, identity);
  } catch (error) {
    if (!existing) throw error;
    console.error(
      "[signup] could not create wallet",
      error instanceof Error ? error.name : "unknown error"
    );
    return undefined;
  } finally {
    await database
      .delete(walletClaims)
      .where(eq(walletClaims.xUserId, identity.xUserId));
  }
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * The next free number of the trial range, for one of Bench's own test
 * accounts: one above the highest given so far, the range's first where none
 * is. Trial sign-ups take one lock between them, held until the transaction
 * ends, so two at once can't read the same highest number.
 */
async function nextTrialTokenNumber(tx: Transaction): Promise<number> {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended('trial-token-number', 0))`
  );
  const [row] = await tx
    .select({ highest: sql<number | null>`max(${users.tokenNumber})` })
    .from(users)
    .where(gte(users.tokenNumber, TRIAL_TOKEN_NUMBER_MIN));
  const next = (row?.highest ?? TRIAL_TOKEN_NUMBER_MIN - 1) + 1;
  if (next > TRIAL_TOKEN_NUMBER_MAX)
    throw new Error("The trial's token numbers are used up");
  return next;
}

/** Existing members always sign in; any other X account signs up (phase 2's open sign-up). */
export async function signInWithX(
  identity: XIdentity,
  client: WalletClient,
  database: Database = db,
  options: {
    /**
     * Whether to write the sign-in's time now. The passkey's step writes it
     * once the session is opened (x-sign-in.ts), so X alone doesn't.
     */
    recordLogin?: boolean;
    /** Bench's own test accounts, by X account id. Default: TRIAL_X_USER_IDS. */
    trialXUserIds?: readonly string[];
  } = {}
): Promise<SignInResult> {
  const recordLogin = options.recordLogin ?? true;
  const trialXUserIds = options.trialXUserIds ?? serverEnv.TRIAL_X_USER_IDS;
  const wallet = await walletForSignIn(database, client, identity);

  return database.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`signup:${identity.xUserId}`}, 0))`
    );

    const [existing] = await tx
      .select({ id: users.id, walletCiphertext: users.walletCiphertext })
      .from(users)
      .where(eq(users.xUserId, identity.xUserId))
      .limit(1);
    if (existing) {
      await tx
        .update(users)
        .set({
          ...(existing.walletCiphertext ? undefined : wallet),
          xHandle: identity.handle,
          xName: identity.name,
          xAvatarUrl: identity.avatarUrl,
          ...(recordLogin ? { lastLoginAt: new Date() } : undefined),
          updatedAt: new Date(),
        })
        .where(eq(users.id, existing.id));
      return { userId: existing.id, isNewUser: false };
    }

    // Another sign-in for this account holds the claim and hasn't finished. Retrying works.
    if (!wallet)
      throw new Error("This account's wallet is still being created");

    // The token is assigned here: by the identity column token_number, or,
    // for one of Bench's own test accounts, from the trial range.
    const member = {
      ...wallet,
      xUserId: identity.xUserId,
      xHandle: identity.handle,
      xName: identity.name,
      xAvatarUrl: identity.avatarUrl,
    };
    const [created] = trialXUserIds.includes(identity.xUserId)
      ? await tx
          .insert(users)
          .overridingSystemValue()
          .values({ ...member, tokenNumber: await nextTrialTokenNumber(tx) })
          .returning({ id: users.id })
      : await tx.insert(users).values(member).returning({ id: users.id });
    return { userId: created.id, isNewUser: true };
  });
}
