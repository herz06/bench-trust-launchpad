import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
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
    /**
     * Phase 2 (migration 0019; the verification round's N-04 and R-H-08): a MAC over the member's
     * id, `email`, `email_verified_at` and `email_epoch` under a key derived from
     * WALLET_ENCRYPTION_KEY (app/lib/server/passkey-crypto.ts, `bench-email-v1`), written when
     * Bench's own code confirmed the address. Codes go only to an address whose MAC holds: one
     * written without the key (a database writer's, or phase 1's backfill) is no proven address.
     * Security notices, which carry no code, go to the address on file where none is proven.
     */
    emailMac: text("email_mac"),
    /**
     * Phase 2 (migration 0019; the follow-up round's F-R-H-08-V2): the address's epoch, which every
     * confirmation of an address and every undo moves on by one, and which `email_mac` covers, so a
     * proof read earlier and written back holds no more. A trigger lets it only move on, one at a
     * time, for every role.
     */
    emailEpoch: integer("email_epoch").default(0).notNull(),
    /**
     * Phase 2 (migration 0019; R-H-08-V1): the address a confirmed change replaced, for 7 days, and
     * the keyed hash of the undo link mailed to it (bound to the member, that address and the
     * deadline), so whoever reads that mailbox can change the address back.
     */
    emailUndoAddress: text("email_undo_address"),
    emailUndoHash: text("email_undo_hash"),
    emailUndoUntil: timestamp("email_undo_until", { withTimezone: true }),
    /** Address a confirmation code was sent to, while onboarding is in progress. */
    pendingEmail: text("pending_email"),
    /**
     * Phase 2 (migration 0019; the re-check round's T-02-1-V1): a MAC over the member's id,
     * `pending_email` and `email_code_sent_at` under a key derived from WALLET_ENCRYPTION_KEY
     * (app/lib/server/proven-email.ts, `bench-pending-email-v1`), written with every code Bench mails
     * to a waiting address and cleared with the code. A waiting address is shown, or sent a new
     * code, only where it holds: one written without the key is no waiting address.
     */
    pendingEmailMac: text("pending_email_mac"),
    /**
     * The current confirmation code's keyed hash: HMAC-SHA256 of the member's id, the address it was
     * mailed to (`pending_email`) and the code under a key derived from WALLET_ENCRYPTION_KEY
     * (app/lib/server/onboarding.ts: emailCodeHash), so a read of the database doesn't give the
     * code, one code gives another hash on every member's row, and a `pending_email` changed after
     * the code went out confirms nothing (the follow-up round's 02-1). A plain SHA-256, as phase 1
     * and phase 2 before migration 0018 stored codes, is nobody's code. The code itself is never
     * stored.
     */
    emailCodeHash: text("email_code_hash"),
    emailCodeExpiresAt: timestamp("email_code_expires_at", { withTimezone: true }),
    emailCodeSentAt: timestamp("email_code_sent_at", { withTimezone: true }),
    /** Wrong guesses for the current code. */
    emailCodeAttempts: integer("email_code_attempts").default(0).notNull(),
    /** Native Bench handle, lowercase. Filled in during onboarding. */
    benchHandle: text("bench_handle"),
    /**
     * Phase 2 (migration 0019): when the sign-up saved `bench_handle`. A handle held by a sign-up
     * that never confirmed its email is freed 7 days after this (app/lib/server/onboarding.ts).
     */
    benchHandleAt: timestamp("bench_handle_at", { withTimezone: true }),
    /**
     * Phase 2 (migration 0019): what the handle reads as (app/lib/onboarding/rules.ts:
     * handleReadsAs): dots and underscores dropped, "rn" read as "m", 0 as o, and 1 and i as l. A
     * new handle that reads as one held already is refused. Not unique: phase 1's members may hold
     * such pairs already, and keep them.
     */
    benchHandleReadsAs: text("bench_handle_reads_as").generatedAlwaysAs(
      sql`translate(replace(regexp_replace(lower(bench_handle), '[._]', '', 'g'), 'rn', 'm'), '01i', 'oll')`,
    ),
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
    /**
     * Phase 2: when Bench barred the member (`scripts/bar-member.ts`, admin only); null while they
     * aren't. A barred member can't sign in, and no session of theirs counts (migration 0018).
     */
    barredAt: timestamp("barred_at", { withTimezone: true }),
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
    index("users_bench_handle_reads_as_index").on(table.benchHandleReadsAs),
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
    /**
     * The cookie value's keyed hash (HMAC-SHA256 under a key derived from WALLET_ENCRYPTION_KEY,
     * app/lib/server/session.ts), so nobody without that key makes an id for a token of their own;
     * `mac` binds the id to its member and expiry. Rows from before keyed ids hold the token's
     * plain SHA-256: those are listed in `unkeyed_sessions`, and each is stored again keyed, with
     * its MAC, on its first use. The raw token is never stored.
     */
    id: text().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
    /**
     * Phase 2 (migration 0018): a MAC over the row's id, member and expiry, under a key derived from
     * WALLET_ENCRYPTION_KEY (app/lib/server/session.ts), so a real keyed id copied onto another
     * member's row, or given a later expiry, opens no session. A row without one, or whose MAC
     * doesn't match, opens nothing. Null on the rows from before keyed ids, which get one when
     * they are stored again keyed, and on what phase 1 still writes until phase 2 replaces it.
     */
    mac: text(),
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

/**
 * Phase 2: a member's sign-in passkeys (docs/connections-and-approvals.md, Wallet authority). Every
 * new sign-in needs one of them after X, checked by Bench's server before the signing session is
 * opened. One passkey can also be the member's pull key on-chain.
 *
 * The public key is stored encrypted (passkey-crypto.ts): the on-chain `pull_keys` account is
 * seeded by the wallet and holds the same keys, so a plain key next to a member would link the
 * member to their wallet (Storage rule 6). Rows are found by the credential id, which never goes
 * on-chain. Rows are never deleted, so "never had a passkey" stays true or false for good: a
 * passkey ends by its state. A trigger (migration 0014) keeps what a row is from changing.
 */
export const passkeys = pgTable(
  "passkeys",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    /** WebAuthn's credential id, base64url. */
    credentialId: text("credential_id").notNull().unique(),
    /** The compressed P-256 public key, sealed to this row (passkey-crypto.ts). */
    keyCiphertext: text("key_ciphertext").notNull(),
    /** What the browser said the passkey can be reached over (usb, internal, hybrid, ...). */
    transports: text().array().notNull().default(sql`'{}'::text[]`),
    /**
     * active: signs in. pending: a replacement after every passkey was lost; it works from
     * `activates_at` and then replaces the active ones. replaced, removed, cancelled: ended.
     */
    state: text().notNull(),
    /** When a replacement takes effect; set for every row that was one. */
    activatesAt: timestamp("activates_at", { withTimezone: true }),
    /**
     * When the mail that warns of a replacement went out. A replacement takes effect, and is
     * shown as waiting, only once it did: one whose mail never went out counts for nothing.
     */
    announcedAt: timestamp("announced_at", { withTimezone: true }),
    createdAt: createdAt(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    /** When the passkey stopped counting; null while active or pending. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    check(
      "passkeys_state",
      sql`${table.state} in ('active', 'pending', 'replaced', 'removed', 'cancelled')`,
    ),
    check(
      "passkeys_credential_id",
      sql`length(${table.credentialId}) between 2 and 1364 and ${table.credentialId} ~ '^[A-Za-z0-9_-]+$'`,
    ),
    check("passkeys_pending_date", sql`${table.state} <> 'pending' or ${table.activatesAt} is not null`),
    check(
      "passkeys_ended",
      sql`(${table.state} in ('active', 'pending')) = (${table.endedAt} is null)`,
    ),
    // A replacement waits 7 days from the moment it was asked for, never less.
    check(
      "passkeys_replacement_delay",
      sql`${table.activatesAt} is null or ${table.activatesAt} >= ${table.createdAt} + interval '7 days'`,
    ),
    // Only a replacement is announced.
    check("passkeys_announced", sql`${table.announcedAt} is null or ${table.activatesAt} is not null`),
    // One replacement waits at a time: starting again cancels the one before.
    uniqueIndex("passkeys_one_pending").on(table.userId).where(sql`${table.state} = 'pending'`),
    // One passkey per member (decided 2026-11-28; migration 0019): a new one comes only as a
    // replacement, which takes effect by replacing the one before.
    uniqueIndex("passkeys_one_active").on(table.userId).where(sql`${table.state} = 'active'`),
    index("passkeys_user_id_index").on(table.userId),
  ],
);

/**
 * Phase 2: the step between X and the passkey at sign-in, for at most 10 minutes. Found only by
 * the hash of a random token in an HttpOnly cookie, never by member. It holds X's identity token
 * (sealed) until the passkey is checked, because only that opens the signing session. A
 * lost-passkey request drops the token for good: X and a code never open a session. Never the
 * member's sub-organization or wallet: those are read again when the session is opened.
 */
export const pendingSignIns = pgTable(
  "pending_sign_ins",
  {
    /**
     * The cookie's token's keyed hash (HMAC-SHA256 under a key derived from WALLET_ENCRYPTION_KEY,
     * `bench-step-id-v1`, app/lib/server/pending-sign-in.ts) since migration 0019; its plain SHA-256
     * before, which nothing finds any more.
     */
    id: text().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The browser's Turnkey session key, which X's token names in its nonce. */
    sessionPublicKey: text("session_public_key").notNull(),
    /** X's identity token, sealed to this row; null once the step became a lost-passkey request. */
    oidcTokenCiphertext: text("oidc_token_ciphertext"),
    /** passkey: sign in with one. create: a first passkey. recovery: a lost-passkey request. */
    step: text().notNull(),
    /** The WebAuthn challenge of the step's next ceremony, base64url. */
    challenge: text().notNull(),
    /** Wrong passkeys on this step. */
    attempts: integer().default(0).notNull(),
    /**
     * The lost-passkey code's keyed hash: HMAC-SHA256 of the member's id, this step's id and the
     * code under a key derived from WALLET_ENCRYPTION_KEY (app/lib/server/pending-sign-in.ts:
     * recoveryCodeHash). The code itself is never stored.
     */
    codeHash: text("code_hash"),
    codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }),
    codeSentAt: timestamp("code_sent_at", { withTimezone: true }),
    codeAttempts: integer("code_attempts").default(0).notNull(),
    codeConfirmedAt: timestamp("code_confirmed_at", { withTimezone: true }),
    /**
     * Phase 2 (migration 0019; the verification round's N-04): a MAC over the step's id, member,
     * step, `code_confirmed_at` and `expires_at` under a key derived from WALLET_ENCRYPTION_KEY
     * (`bench-step-confirm-v1`), written when the member's code was right. A lost passkey's new
     * passkey is taken only from a step whose MAC holds: a confirmation written without the key
     * confirms nothing.
     */
    confirmationMac: text("confirmation_mac"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check("pending_sign_ins_step", sql`${table.step} in ('passkey', 'create', 'recovery')`),
    check(
      "pending_sign_ins_token",
      sql`(${table.step} = 'recovery') = (${table.oidcTokenCiphertext} is null)`,
    ),
    check("pending_sign_ins_session_key", sql`${table.sessionPublicKey} ~ '^0[23][0-9a-f]{64}$'`),
    check("pending_sign_ins_challenge", sql`${table.challenge} ~ '^[A-Za-z0-9_-]{43}$'`),
    index("pending_sign_ins_user_id_index").on(table.userId),
  ],
);

/**
 * Phase 2: one-time WebAuthn challenges outside sign-in: adding, removing and stopping in
 * Settings, an email change, and the signed-out stop page. Each is taken once, within 5 minutes.
 */
export const webauthnChallenges = pgTable(
  "webauthn_challenges",
  {
    /** base64url, 32 random bytes. */
    challenge: text().primaryKey(),
    /** Whose ceremony it is; null on the signed-out stop page, where the passkey says whose. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }),
    purpose: text().notNull(),
    /** remove: the passkey to remove. */
    passkeyId: uuid("passkey_id"),
    /** email: SHA-256 of the new address, so the approval holds for that address only. */
    target: text(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    check(
      "webauthn_challenges_purpose",
      sql`${table.purpose} in ('add', 'remove', 'stop', 'email', 'stop_page')`,
    ),
    check(
      "webauthn_challenges_member",
      sql`(${table.purpose} = 'stop_page') = (${table.userId} is null)`,
    ),
    // A removal's challenge names its passkey, an email change's its address, and nothing else does.
    check(
      "webauthn_challenges_passkey",
      sql`(${table.purpose} = 'remove') = (${table.passkeyId} is not null)`,
    ),
    check(
      "webauthn_challenges_target",
      sql`(${table.purpose} = 'email') = (${table.target} is not null)`,
    ),
    index("webauthn_challenges_user_id_index").on(table.userId),
  ],
);

/**
 * Phase 2: lost-passkey codes sent per member: a limit that holds across sign-ins and server
 * restarts (3 codes a day). Wrong codes count in their own step (`pending_sign_ins`); the app
 * writes no 'wrong' rows any more.
 */
export const recoveryCodeEvents = pgTable(
  "recovery_code_events",
  {
    id: uuid().primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text().notNull(),
    at: timestamp({ withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    check("recovery_code_events_kind", sql`${table.kind} in ('sent', 'wrong')`),
    index("recovery_code_events_user_at_index").on(table.userId, table.at),
  ],
);

/**
 * Phase 2 (migration 0019; the verification round's N-19): a member's lost-passkey code, one at a
 * time. It is the member's, not one sign-in step's: any of their steps can take a code that was
 * mailed in its 10 minutes, so whoever else holds their X account and asks for codes only mails
 * the member codes the member can use. Its keyed hash is bound to the member and to when it was
 * sent (app/lib/server/pending-sign-in.ts: recoveryCodeHash); five wrong tries end it, across
 * steps. A right code is taken once: the row goes.
 */
export const recoveryCodes = pgTable("recovery_codes", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  codeHash: text("code_hash").notNull(),
  sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  attempts: integer().default(0).notNull(),
});

/**
 * Phase 2 (migration 0019; the verification round's N-24): a member's session epoch, which every
 * session row's MAC covers (app/lib/server/session.ts); 0 for a member without a row. Ending the
 * member's sessions adds one, so a row deleted then and put back as it was opens nothing. A trigger
 * lets it only grow and never go, for every role. A table of its own, not a column of `users`: it
 * changes where the member's passkeys are locked, which must not wait on their row.
 */
export const sessionEpochs = pgTable(
  "session_epochs",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "restrict" }),
    epoch: integer().default(0).notNull(),
  },
  (table) => [check("session_epochs_epoch", sql`${table.epoch} >= 0`)],
);

/**
 * Phase 2: each token number's metadata file, uploaded ahead of its token (when its member finishes
 * signing up, or by `open-tokens --prepare-files`), so a token opens at its first connection without
 * waiting minutes for arweave.net (app/lib/server/token-files.ts; docs/creator-withdrawal-model.md,
 * Token metadata). A row is never trusted: before any token links the file, the opener reads it back
 * from arweave.net and compares it byte for byte with the file it builds itself. The number alone,
 * which is public on-chain once its token exists: no member, wallet or lookup hash.
 */
export const tokenFiles = pgTable(
  "token_files",
  {
    /** The token number the file is for (`users.token_number`). */
    tokenNumber: integer("token_number").primaryKey(),
    /** `https://arweave.net/<43-character id>`, the only form `create_token` accepts. */
    uri: text().notNull(),
    /** SHA-256 of the file's bytes, hex: a file for another image or text is told apart without a read. */
    contentSha256: text("content_sha256").notNull(),
    /** Where it was uploaded: Arweave, or the fake storage of local chains and tests. */
    storageKind: text("storage_kind").notNull(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull(),
  },
  (table) => [
    check("token_files_number", sql`${table.tokenNumber} between 1 and 99999999`),
    check("token_files_uri", sql`${table.uri} ~ '^https://arweave\\.net/[A-Za-z0-9_-]{43}$'`),
    check("token_files_sha256", sql`${table.contentSha256} ~ '^[0-9a-f]{64}$'`),
    check("token_files_storage_kind", sql`${table.storageKind} in ('arweave', 'fake')`),
  ],
);

/**
 * Phase 2, step 15: each trusted-sale order's hidden trust level, kept so Bench can reveal every order
 * right after the close (app/lib/server/trust-levels.ts; docs/creator-withdrawal-model.md, Presale
 * and launch). A deposit puts only the order's seal on the chain, in its ticket; Bench stores the
 * level and the secret the seal was made with before it signs the deposit's approval, and signs
 * only seals it holds. Rows are deleted once the token's payouts are done.
 *
 * The seal and the mint, both public on-chain, and the level sealed to them (AES-256-GCM,
 * app/lib/server/trust-level-crypto.ts): no member, wallet or lookup hash, and nothing readable
 * from the database alone. A written exception to storage rule 7 ("No approvals table",
 * docs/connections-and-approvals.md): what a seal stands for is all it keeps.
 */
export const trustLevels = pgTable(
  "trust_levels",
  {
    /** The order's seal as its ticket holds it (`fill::seal_of`), 64 lower-case hex digits. */
    seal: text().primaryKey(),
    /** The token whose trusted sale the order is in. */
    mint: text().notNull(),
    /** The level, the secret and what the member typed, sealed to this mint and seal. */
    levelCiphertext: text("level_ciphertext").notNull(),
    createdAt: createdAt(),
  },
  (table) => [
    index("trust_levels_mint_index").on(table.mint),
    check("trust_levels_seal", sql`${table.seal} ~ '^[0-9a-f]{64}$'`),
    check("trust_levels_mint", sql`${table.mint} ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$'`),
  ],
);

/**
 * Phase 2, step 17: an owner's "closing soon" signal (docs/creator-withdrawal-model.md, Closing the
 * trusted sale, rule 7; app/lib/server/closing-soon.ts). While their trusted sale is open, an owner
 * tells their connections that they mean to close it soon: each connection is mailed, and sees a
 * green circle around the owner's picture for 3 days. One row per owner, with when they last did:
 * a press moves it forward only once those 3 days are over, and the app can't remove it, so a
 * signal can't be taken back early. A member and a time: no wallet, no token, nothing on-chain.
 */
export const closingSoon = pgTable("closing_soon", {
  /** The owner who said the close is coming. */
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  /** When they last said so. The signal lasts 3 days from then (app/lib/closing-soon/types.ts). */
  activatedAt: timestamp("activated_at", { withTimezone: true }).notNull(),
});

/**
 * Phase 2 (migration 0018): the sessions that were stored by their token's plain SHA-256 when
 * session ids became keyed, listed by the migration itself. Only these are still found by the old
 * hash, and each is stored again under its keyed id the first time it is used
 * (app/lib/server/session.ts). The app may read the list, never add to it: a session row written
 * without the server's key can't make itself one of these. A row goes with its session (ON DELETE
 * CASCADE), so the list only shrinks.
 */
export const unkeyedSessions = pgTable("unkeyed_sessions", {
  id: text()
    .primaryKey()
    .references(() => sessions.id, { onDelete: "cascade" }),
});

/**
 * Phase 2, round 3 (migration 0020; the verification round's N-06, the follow-up round's 05-2): how many
 * of Bench's mails of each kind went out on a day, UTC by the database's clock, for every server together
 * (`scope` "all"), and of each security kind to one address (`scope` the address's keyed hash, "a." and an
 * HMAC under the server's key, never the address). A mail is counted before it goes, and only while its
 * kind's cap for the day and its address's share of it leave room (app/lib/server/mail-caps.ts; the
 * kinds, caps and shares: app/lib/server/mail-kinds.ts). An address's rows older than a week are deleted.
 * No address, nothing of a mail.
 */
export const mailDayCounts = pgTable(
  "mail_day_counts",
  {
    day: date({ mode: "string" }).notNull(),
    /** The mail's kind (mail-kinds.ts). */
    kind: text().notNull(),
    /** "all", or an address's keyed hash (mail-caps.ts). */
    scope: text().notNull(),
    sent: integer().default(0).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.kind, table.scope] }),
    check("mail_day_counts_sent", sql`${table.sent} >= 0`),
  ],
);

/**
 * Phase 2, round 3 (migration 0020; the verification round's N-07): what Bench's payer paid on a day,
 * UTC by the database's clock, by kind: for everyone (`scope` "all"), per member (`scope` their id),
 * and the settle job's day (kind "settle_job", scope "job"). Counted before the payer signs, and only
 * while the day's allowance leaves room (app/lib/server/payer-budget.ts; the kinds and allowances:
 * app/lib/server/payer-kinds.ts). Lamports and a member's id: no wallet, no token.
 */
export const payerDaySpend = pgTable(
  "payer_day_spend",
  {
    day: date({ mode: "string" }).notNull(),
    /** What the payer paid for (payer-kinds.ts). */
    kind: text().notNull(),
    /** "all", a member's id, or "job". */
    scope: text().notNull(),
    lamports: bigint({ mode: "bigint" }).default(0n).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.day, table.kind, table.scope] }),
    check("payer_day_spend_lamports", sql`${table.lamports} >= 0`),
  ],
);
