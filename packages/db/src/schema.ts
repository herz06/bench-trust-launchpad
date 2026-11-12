import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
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
    /**
     * Phase 2: when the member published their profile, which shows everyone whose token theirs
     * is; null while the profile is private. Publishing is permanent: once this is set, a trigger
     * (migration 0011) refuses every later change of it, for every role.
     */
    profilePublishedAt: timestamp("profile_published_at", { withTimezone: true }),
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

/**
 * Phase 2: what Bench's own program did on live tokens, read from the chain: every pull, every
 * restart finished by `reseed`, every fee claim and every collection. A copy of public chain
 * data, kept so a token's history and Bench's accounting don't have to be read from the chain
 * each time.
 *
 * A row's amounts come from the program's own event in the transaction's logs. Where the logs
 * were cut off or don't say what the transaction's instructions did, the row is there without
 * them (a pull without its number): that it happened is known from the instruction. A collection
 * is the exception: anyone can send one, so its amounts are then read from the transfers the
 * instruction itself made. A row of the kind `unreadable` marks a transaction whose logs show an
 * event of the token that no instruction in it accounts for.
 *
 * Deliberately no wallet, no member and no lookup hash: a row names its transaction, and whoever
 * signed it is found on the chain. Rows are only ever added.
 */
export const tokenEvents = pgTable(
  "token_events",
  {
    /** The token's mint (a Solana address). One transaction can hold rows of several tokens. */
    mint: text().notNull(),
    /** The transaction's signature. */
    signature: text().notNull(),
    /** The row's place among the token's rows of its transaction, from 0. */
    ordinal: integer().notNull(),
    kind: text().notNull(),
    slot: bigint({ mode: "bigint" }).notNull(),
    /** The block's time. */
    blockTime: timestamp("block_time", { withTimezone: true }).notNull(),
    /** A pull: which pull of this token it was, from 1. */
    pullNumber: integer("pull_number"),
    /** A pull or a claim: lamports paid into the owner's wallet. */
    paidLamports: bigint("paid_lamports", { mode: "bigint" }),
    /** A pull or a collection: the owner's lamports left in the token's SOL vault. */
    keptLamports: bigint("kept_lamports", { mode: "bigint" }),
    /** A pull, a claim or a collection: the position's fees taken out of the pool, and Bench's half. */
    feesLamports: bigint("fees_lamports", { mode: "bigint" }),
    benchFeesLamports: bigint("bench_fees_lamports", { mode: "bigint" }),
    /** A pull or a restart: vault tokens sold, in base units. */
    tokensSold: bigint("tokens_sold", { mode: "bigint" }),
    /** A restart: lamports its finishing sell brought. */
    reseedLamports: bigint("reseed_lamports", { mode: "bigint" }),
    /** A pull: whether its restart was left to `reseed`. */
    restartPending: boolean("restart_pending"),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.mint, table.signature, table.ordinal] }),
    check(
      "token_events_kind",
      sql`${table.kind} in ('pulled', 'reseeded', 'fees_claimed', 'fees_collected', 'unreadable')`,
    ),
    // A token's pulls are numbered by the program: each number once.
    uniqueIndex("token_events_pull_number_unique").on(table.mint, table.pullNumber),
    index("token_events_mint_slot_index").on(table.mint, table.slot),
  ],
);

/**
 * Phase 2: how far each token's own transactions have been read: every slot up to `slot`, each of
 * them whole. The reader goes by the slot alone and never reads at or below it again.
 */
export const tokenEventCursors = pgTable("token_event_cursors", {
  /** The token's mint. */
  mint: text().primaryKey(),
  /** A transaction of that slot, for a person who looks. */
  signature: text().notNull(),
  /** The newest slot read whole. */
  slot: bigint({ mode: "bigint" }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Phase 2: one row per pull that was checked for front-running (docs/creator-withdrawal-model.md,
 * Pull without warning 7): the facts, from which the verdict is worked out when it is reported.
 * A pull without a row hasn't been checked yet. Rows are only ever added.
 *
 * A check is of a pull's transaction and its token's pool: what left that pool before that
 * transaction. So it is named by both, and pulls of two tokens in one transaction each have
 * their own.
 */
export const pullChecks = pgTable(
  "pull_checks",
  {
    /** The pull's signature. */
    pullSignature: text("pull_signature").notNull(),
    /** The pulled token's mint. */
    mint: text().notNull(),
    slot: bigint({ mode: "bigint" }).notNull(),
    /** The pull's place in its block. */
    txIndex: integer("tx_index").notNull(),
    /** The validator that produced the pull's block, by identity; null if it can't be told. */
    leader: text(),
    /**
     * The first slot of the 151 blocks before the pull, as long as its blockhash can have lived;
     * null if the pull didn't come through Bench.
     */
    windowStartSlot: bigint("window_start_slot", { mode: "bigint" }),
    /** From when on everything before the pull was read. */
    contextStartTime: timestamp("context_start_time", { withTimezone: true }).notNull(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.pullSignature, table.mint] })],
);

/**
 * Phase 2: the transactions that took SOL out of a pool before a checked pull. No wallet: who
 * sent one is found from its signature on the chain.
 */
export const pullCheckOutflows = pgTable(
  "pull_check_outflows",
  {
    /** The check it belongs to: the pull's signature and the pulled token's mint. */
    pullSignature: text("pull_signature").notNull(),
    mint: text().notNull(),
    /** The transaction that took SOL out. */
    signature: text().notNull(),
    slot: bigint({ mode: "bigint" }).notNull(),
    /** The block's time; null if the node didn't say. */
    blockTime: timestamp("block_time", { withTimezone: true }),
    /** Its place in its block, where the check read that block whole; null otherwise. */
    txIndex: integer("tx_index"),
    /** The validator that led its slot, by identity; null if it can't be told. */
    leader: text(),
    /** Lamports that left the pool's SOL vault, less what Bench's own events account for. */
    solOutLamports: bigint("sol_out_lamports", { mode: "bigint" }).notNull(),
    /** How the pool's token vault changed, in base units: up for a sell, down for a withdrawal. */
    tokenDelta: bigint("token_delta", { mode: "bigint" }).notNull(),
  },
  (table) => [
    // Named here, like the key below: the generated names are longer than Postgres keeps.
    primaryKey({
      name: "pull_check_outflows_pk",
      columns: [table.pullSignature, table.mint, table.signature],
    }),
    // An outflow belongs to a pull's check.
    foreignKey({
      name: "pull_check_outflows_pull_fk",
      columns: [table.pullSignature, table.mint],
      foreignColumns: [pullChecks.pullSignature, pullChecks.mint],
    }),
  ],
);

/**
 * Phase 2: which version of Bench's terms a member accepted, and when. One row per member and
 * version. Rows are only ever added: triggers (migration 0011) refuse to change or remove one,
 * for every role, so what a member agreed to can't be rewritten afterwards. A member with a row
 * here can't be deleted (members are anonymized, never deleted).
 */
export const termsAcceptances = pgTable(
  "terms_acceptances",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** The version of the terms, as the app names it. */
    version: text().notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [primaryKey({ columns: [table.userId, table.version] })],
);

/**
 * Phase 2: when the job that keeps every live token's holders (app/lib/server/index-holders.ts)
 * last read a token's holders, and what that read kept. One row per token read at least once; a
 * token never read has none. Rewritten with the token's rows in token_holders, in one transaction.
 */
export const tokenHolderReads = pgTable("token_holder_reads", {
  /** The token's mint (a Solana address). */
  mint: text().primaryKey(),
  /** When the read began. */
  readAt: timestamp("read_at", { withTimezone: true }).notNull(),
  /** How many holders the read kept: the token's rows in token_holders. */
  holders: integer().notNull(),
  /** The token had more holders than a read keeps (the largest 10,000): the smallest are left out. */
  cut: boolean().notNull(),
});

/**
 * Phase 2: who holds each live token, as the job read it from the chain, for the leaderboard once
 * there are more live tokens than it reads on demand. A wallet and the token's base units it holds
 * across all its token accounts of the mint, counted as a token's page counts them
 * (app/lib/server/holders-book.ts): the pool's and Bench's own token accounts left out, and a
 * wallet that holds nothing is no holder.
 *
 * Chain data only: a mint, a wallet, an amount. Deliberately no member and no lookup hash next to a
 * wallet (docs/connections-and-approvals.md, Storage 6). A token's rows are all of one read: each
 * read replaces them whole, together with the token's row in token_holder_reads.
 */
export const tokenHolders = pgTable(
  "token_holders",
  {
    /** The token's mint: its read in token_holder_reads. */
    mint: text().notNull(),
    /** The wallet: the owner of the token accounts. */
    wallet: text().notNull(),
    /** Base units of the token, summed over the wallet's token accounts of the mint. */
    amount: bigint({ mode: "bigint" }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.mint, table.wallet] }),
    // A wallet that holds nothing is no holder.
    check("token_holders_amount_positive", sql`${table.amount} > 0`),
    // A holder belongs to its token's read: no rows of a token that was never read.
    foreignKey({
      name: "token_holders_read_fk",
      columns: [table.mint],
      foreignColumns: [tokenHolderReads.mint],
    }),
  ],
);
