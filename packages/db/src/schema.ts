import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).defaultNow().notNull();

/**
 * A Bench member. Rows are only created when someone signs in with X and
 * at least one pending connection request is waiting for their X account
 * (or their handle is on the founder allowlist).
 */
export const users = pgTable(
  "users",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** X's numeric account id. Stable across handle changes. */
    xUserId: text("x_user_id").notNull().unique(),
    /** Lowercase X handle without "@", refreshed on every sign-in. */
    xHandle: text("x_handle").notNull(),
    xName: text("x_name"),
    xAvatarUrl: text("x_avatar_url"),
    /** Confirmed email address. Set once the user enters the code sent to it. */
    email: text(),
    /** When `email` was confirmed with a code. Members from before codes existed were backfilled. */
    emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
    /** Address a confirmation code was sent to, while onboarding is in progress. */
    pendingEmail: text("pending_email"),
    /** SHA-256 of the current confirmation code; the code itself is never stored. */
    emailCodeHash: text("email_code_hash"),
    emailCodeExpiresAt: timestamp("email_code_expires_at", { withTimezone: true }),
    emailCodeSentAt: timestamp("email_code_sent_at", { withTimezone: true }),
    /** Wrong guesses for the current code. */
    emailCodeAttempts: integer("email_code_attempts").default(0).notNull(),
    /** Native Bench handle, lowercase. Filled in during onboarding. */
    benchHandle: text("bench_handle"),
    /** Display name. Filled in during onboarding. */
    name: text(),
    /**
     * The user's token, assigned at sign-up and shown as "PT <n>".
     * Visible only to the user, their connections, and people they send a
     * connection request to.
     */
    tokenNumber: integer("token_number").generatedAlwaysAsIdentity().notNull(),
    /**
     * The user's Turnkey wallet, created at sign-up as preparation for phase 2,
     * encrypted so the database alone can't link a person to a wallet (wallet-crypto.ts).
     * Server-side only: no API response or page may include these. Null only for
     * members who haven't signed in since wallets were added or encrypted.
     */
    walletCiphertext: text("wallet_ciphertext"),
    /** Keyed hash of the wallet address: keeps wallets unique and lets phase 2 find a wallet's owner. */
    walletLookupHash: text("wallet_lookup_hash").unique(),
    onboardedAt: timestamp("onboarded_at", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    uniqueIndex("users_token_number_unique").on(table.tokenNumber),
    uniqueIndex("users_bench_handle_unique").on(table.benchHandle),
    uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`),
    index("users_x_handle_index").on(table.xHandle),
  ],
);

/** X accounts with a wallet being created right now. Rows last only as long as the sign-in. */
export const walletClaims = pgTable("wallet_claims", {
  xUserId: text("x_user_id").primaryKey(),
  claimedAt: timestamp("claimed_at", { withTimezone: true }).defaultNow().notNull(),
});

export const sessions = pgTable(
  "sessions",
  {
    /** SHA-256 of the cookie value; the raw token is never stored. */
    id: text().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [index("sessions_user_id_index").on(table.userId)],
);

export const connectionRequestStatus = pgEnum("connection_request_status", [
  "pending",
  "accepted",
  "ignored",
  "withdrawn",
]);

/**
 * An invitation from a Bench member to an X account. The recipient does not
 * have to be on Bench yet: requests are addressed to the X account id, so
 * they are waiting when the recipient signs up.
 */
export const connectionRequests = pgTable(
  "connection_requests",
  {
    id: uuid().primaryKey().defaultRandom(),
    fromUserId: uuid("from_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    toXUserId: text("to_x_user_id").notNull(),
    /** Snapshot of the recipient's X profile when the request was sent. */
    toXHandle: text("to_x_handle").notNull(),
    toXName: text("to_x_name"),
    toXAvatarUrl: text("to_x_avatar_url"),
    status: connectionRequestStatus().default("pending").notNull(),
    createdAt: createdAt(),
    respondedAt: timestamp("responded_at", { withTimezone: true }),
  },
  (table) => [
    // One open request per sender and recipient. Ignored requests stay open
    // from the sender's side, so they also block a duplicate.
    uniqueIndex("connection_requests_open_unique")
      .on(table.fromUserId, table.toXUserId)
      .where(sql`${table.status} in ('pending', 'ignored')`),
    index("connection_requests_to_x_user_id_index").on(table.toXUserId),
    index("connection_requests_from_user_id_index").on(table.fromUserId),
  ],
);

/** Accepted connections. Permanent: there is no way to remove one. */
export const connections = pgTable(
  "connections",
  {
    /** The smaller of the two user ids, so each pair is stored once. */
    userAId: uuid("user_a_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    userBId: uuid("user_b_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    requestId: uuid("request_id")
      .notNull()
      .unique()
      .references(() => connectionRequests.id),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.userAId, table.userBId] }),
    check("connections_ordered_pair", sql`${table.userAId} < ${table.userBId}`),
    index("connections_user_b_id_index").on(table.userBId),
  ],
);

/** X accounts that tried to sign up without a connection request. */
export const accessRequests = pgTable("access_requests", {
  xUserId: text("x_user_id").primaryKey(),
  xHandle: text("x_handle").notNull(),
  xName: text("x_name"),
  xAvatarUrl: text("x_avatar_url"),
  attempts: integer().default(1).notNull(),
  firstAttemptAt: timestamp("first_attempt_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
  lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/**
 * Phase 2: owners' signed `close_sale` transactions that Bench is still resending. Each one
 * uses one of Bench's durable nonce accounts, and the primary key lets only one transaction
 * hold a nonce account at a time. A row goes when its transaction has landed or can't land
 * anymore. Deliberately no member id: the signed transaction is all the resend needs.
 */
export const pendingCloses = pgTable("pending_closes", {
  /** The durable nonce account the transaction uses (a Solana address). */
  nonceAccount: text("nonce_account").primaryKey(),
  /** The fully signed transaction, as base64 wire bytes: resent exactly as stored. */
  transaction: text().notNull(),
  createdAt: createdAt(),
});
