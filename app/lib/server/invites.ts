import "server-only";
import {
  closingSoon,
  connectionRequests,
  connections,
  users,
} from "@bench-network/db";
import {
  aliasedTable,
  and,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { CLOSING_SOON_SECONDS } from "../closing-soon/types";
import { isTrialTokenNumber } from "../trial-tokens";
import { endSeconds, signalEnd } from "./closing-soon";
import type {
  ConnectionsLimits,
  ConnectionsOverview,
  ConnectionsPerson,
  InviteSender,
} from "../connections/types";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { MEMBER_ID } from "./member-sql";

/**
 * Invites and connections in Bench's database
 * (docs/connections-and-approvals.md, sections 1 and 2): sending an invite,
 * accepting one, and what the Connections page lists. Phase 1's rules, kept:
 *
 * - **An invite is addressed to an X account id,** so it waits for someone
 *   who isn't on Bench yet, and never follows a handle to its next owner.
 *   The id comes from a lookup of the handle (x-directory.ts), which the
 *   caller makes: nothing here takes an id from a browser.
 * - **Everything between two X accounts is serialized** by a lock on the
 *   pair, inside one transaction: two invites crossing, or two accepts of
 *   one invite, leave one invite and one connection.
 * - **Only the invited X account can accept,** and accepting is the only
 *   thing that can be done with an invite. Invites and connections are
 *   permanent: the database refuses to change or remove them
 *   (migrations 0006 and 0007), so nothing here tries.
 * - **A barred member's invites go with their bar** (the verification
 *   round's N-26; member-bar.ts): one they sent before it can't be accepted
 *   ("no longer available", as anything else is), and isn't listed to the
 *   person invited. Lifting the bar brings them back as they were.
 * - **A member sends at most 20 invites in 24 hours** (decided
 *   2026-11-23; it was 50). Accepting has no such limit. The count and the
 *   invite that follows it are one step per sender (a lock on the sender,
 *   taken after the pair's), so invites sent at once can't pass it.
 *   `assertInvitesLeft` says the same before an X account is looked up, so
 *   a member past the limit costs no lookup.
 *
 * What leaves this module names members by their internal id only where
 * the caller needs it for the next step (opening tokens, a mail); the rows
 * for a page hold what that page's viewer may see of the other person and
 * nothing else of them. No wallet is read here at all.
 */

/** The most invites one member can send in 24 hours (decided 2026-11-23; it was 50). */
export const DAILY_INVITE_LIMIT = 20;
/** Rows of one list in one answer at the most, so a single request stays cheap. */
export const CONNECTIONS_MAX_ROWS = 1_000;
/** Rows per list at first, and how many more each "Load more" adds. */
export const CONNECTIONS_PAGE = 10;

export type InviteRefusal =
  | "self"
  | "already_connected"
  | "already_invited"
  | "they_invited_you"
  | "daily_limit"
  | "not_invitable"
  | "not_found";

/** Why an invite wasn't sent or accepted: a code for the page, and a sentence for the member. */
export class InviteError extends Error {
  constructor(
    readonly code: InviteRefusal,
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "InviteError";
  }
}

/** The member who acts: their row's id and their X account. */
export type InviteMember = { id: string; xUserId: string };

/** The X account an invite goes to, as the lookup gave it (x-directory.ts). */
export type Invitee = {
  /** X's numeric account id. */
  id: string;
  /** Lowercase, without "@". */
  handle: string;
  name: string;
  avatarUrl: string | null;
};

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/** Serializes everything that touches the relationship between two X accounts. */
async function lockPair(tx: Transaction, xUserIdA: string, xUserIdB: string) {
  const key = [xUserIdA, xUserIdB].sort().join(":");
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`pair:${key}`}, 0))`
  );
}

/**
 * Serializes one member's invites, so the day's count and the invite that
 * follows it are one step. Always taken after the pair's lock, and by
 * nothing that takes a pair's lock afterwards: no two transactions can wait
 * for each other over these.
 */
async function lockSender(tx: Transaction, memberId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`sender:${memberId}`}, 0))`
  );
}

/** How many invites a member has sent in the 24 hours before `now`. */
async function sentInLastDay(
  reader: Pick<Database, "select">,
  memberId: string,
  now: Date
): Promise<number> {
  const [{ sentToday }] = await reader
    .select({ sentToday: count() })
    .from(connectionRequests)
    .where(
      and(
        eq(connectionRequests.fromUserId, memberId),
        gt(
          connectionRequests.createdAt,
          new Date(now.getTime() - 24 * 60 * 60 * 1000)
        )
      )
    );
  return sentToday;
}

const dailyLimitReached = () =>
  new InviteError(
    "daily_limit",
    429,
    `You can send up to ${DAILY_INVITE_LIMIT} invites a day. Try again tomorrow.`
  );

/**
 * Rejects with the day's refusal if `memberId` has no invite left today.
 * For the caller to ask before it looks an X account up: someone past the
 * limit then costs no lookup. It decides nothing: `sendInvite` counts again
 * under its lock.
 */
export async function assertInvitesLeft(
  memberId: string,
  deps: { database?: Database; now?: () => Date } = {}
): Promise<void> {
  const now = deps.now ?? (() => new Date());
  if (
    (await sentInLastDay(deps.database ?? db, memberId, now())) >=
    DAILY_INVITE_LIMIT
  )
    throw dailyLimitReached();
}

/** A pair as `connections` stores it: the smaller member id first. */
function orderedPair(memberA: string, memberB: string) {
  return memberA < memberB
    ? { userAId: memberA, userBId: memberB }
    : { userAId: memberB, userBId: memberA };
}

/** An invite that is still open from its sender's side: phase 1's "ignored" looked pending to them. */
const OPEN = ["pending", "ignored"] as const;

/**
 * Sends `me`'s invite to the X account `invitee`. Resolves with the new
 * invite's id and, where the invited account is a member with a confirmed
 * email, that address: the caller mails them that an invitation is waiting,
 * after this has committed, so the invite stands even if the mail fails.
 *
 * Rejects with an `InviteError`: for an invite to oneself, to a connection,
 * to someone already invited, to someone who has invited `me` (their invite
 * is the one to accept: if it was ignored in phase 1 it is brought back),
 * past the day's limit, and between one of Bench's own test accounts and
 * anyone who isn't one (`not_invitable`).
 */
export async function sendInvite(
  me: InviteMember,
  invitee: Invitee,
  deps: {
    database?: Database;
    now?: () => Date;
    /** Bench's own test accounts, by X account id. Default: TRIAL_X_USER_IDS. */
    trialXUserIds?: readonly string[];
  } = {}
): Promise<{ requestId: string; mailTo: string | null }> {
  const database = deps.database ?? db;
  const now = deps.now ?? (() => new Date());
  const trialXUserIds = deps.trialXUserIds ?? serverEnv.TRIAL_X_USER_IDS;
  if (invitee.id === me.xUserId)
    throw new InviteError("self", 400, "You can't invite yourself");

  const outcome = await database.transaction(async (tx) => {
    await lockPair(tx, me.xUserId, invitee.id);

    const [target] = await tx
      .select({
        id: users.id,
        email: users.email,
        emailVerifiedAt: users.emailVerifiedAt,
        tokenNumber: users.tokenNumber,
      })
      .from(users)
      .where(eq(users.xUserId, invitee.id))
      .limit(1);

    // Bench's own test accounts connect only with each other. Before
    // anything else: nothing of an invite across that line is written.
    const [mine] = await tx
      .select({ tokenNumber: users.tokenNumber })
      .from(users)
      .where(eq(users.id, me.id))
      .limit(1);
    if (
      isTrialAccount(mine, me.xUserId, trialXUserIds) !==
      isTrialAccount(target, invitee.id, trialXUserIds)
    )
      return { kind: "not_invitable" as const };

    if (target) {
      const [connected] = await tx
        .select({ requestId: connections.requestId })
        .from(connections)
        .where(
          and(
            eq(connections.userAId, orderedPair(me.id, target.id).userAId),
            eq(connections.userBId, orderedPair(me.id, target.id).userBId)
          )
        )
        .limit(1);
      if (connected) return { kind: "already_connected" as const };

      const [reverse] = await tx
        .select({
          id: connectionRequests.id,
          status: connectionRequests.status,
        })
        .from(connectionRequests)
        .where(
          and(
            eq(connectionRequests.fromUserId, target.id),
            eq(connectionRequests.toXUserId, me.xUserId),
            inArray(connectionRequests.status, [...OPEN])
          )
        )
        .limit(1);
      if (reverse) {
        // An invite of theirs that `me` ignored in phase 1 is brought back,
        // so it can be accepted. Returned, not thrown: this has to commit.
        if (reverse.status === "ignored")
          await tx
            .update(connectionRequests)
            .set({ status: "pending", respondedAt: null })
            .where(eq(connectionRequests.id, reverse.id));
        return { kind: "they_invited_you" as const };
      }
    }

    const [existing] = await tx
      .select({ id: connectionRequests.id })
      .from(connectionRequests)
      .where(
        and(
          eq(connectionRequests.fromUserId, me.id),
          eq(connectionRequests.toXUserId, invitee.id),
          inArray(connectionRequests.status, [...OPEN])
        )
      )
      .limit(1);
    if (existing) return { kind: "already_invited" as const };

    // From here to the insert, one of this sender's invites at a time.
    await lockSender(tx, me.id);
    if ((await sentInLastDay(tx, me.id, now())) >= DAILY_INVITE_LIMIT)
      return { kind: "daily_limit" as const };

    const [created] = await tx
      .insert(connectionRequests)
      .values({
        fromUserId: me.id,
        toXUserId: invitee.id,
        toXHandle: invitee.handle,
        toXName: invitee.name || null,
        toXAvatarUrl: invitee.avatarUrl,
        createdAt: now(),
      })
      .returning({ id: connectionRequests.id });
    return {
      kind: "created" as const,
      requestId: created.id,
      // Only an address its owner has confirmed gets mail.
      mailTo: target?.emailVerifiedAt ? target.email : null,
    };
  });

  switch (outcome.kind) {
    case "created":
      return { requestId: outcome.requestId, mailTo: outcome.mailTo };
    case "already_connected":
      throw new InviteError(
        "already_connected",
        409,
        `You are already connected with @${invitee.handle}`
      );
    case "they_invited_you":
      throw new InviteError(
        "they_invited_you",
        409,
        `@${invitee.handle} has already invited you. Accept it under Invites received.`
      );
    case "already_invited":
      throw new InviteError(
        "already_invited",
        409,
        `You have already invited @${invitee.handle}`
      );
    case "daily_limit":
      throw dailyLimitReached();
    case "not_invitable":
      throw new InviteError(
        "not_invitable",
        403,
        "This account can't be invited"
      );
  }
}

/**
 * Whether an account is one of Bench's own test accounts for the trial
 * launch (docs/docs-index.md, step 19). Those connect only with each other,
 * so that no member ever has one among their connections, and a connection
 * can never be removed: an invite between one of them and anyone else is
 * never sent and never accepted.
 *
 * What says so is the member's token number, which never changes: a trial
 * number (../trial-tokens.ts). An X account that hasn't signed up has no
 * number yet, and is one if TRIAL_X_USER_IDS lists it: a trial number is
 * what it would get (signup.ts). So an account that leaves that list later
 * stays on its side of the line.
 */
function isTrialAccount(
  member: { tokenNumber: number } | undefined,
  xUserId: string,
  trialXUserIds: readonly string[]
): boolean {
  return member
    ? isTrialTokenNumber(member.tokenNumber)
    : trialXUserIds.includes(xUserId);
}

/** An invite's id is a uuid, like a member's. */
const INVITE_ID = MEMBER_ID;

const UNAVAILABLE = () =>
  new InviteError("not_found", 404, "This invite is no longer available");

/**
 * `me` accepts the invite `requestId`: the two are connected, for good.
 * Resolves with the other member's id, for the caller to open both tokens
 * once the answer is out (token-opening.ts: openTokensForConnection).
 *
 * Only an invite addressed to `me`'s X account that is still pending, from
 * a sender Bench hasn't barred, can be accepted; anything else is "no longer
 * available", without saying which. So is an invite between one of Bench's
 * own test accounts and anyone who isn't one. The sender's bar is read again under a
 * lock on their row, which a bar's own transaction takes too: a bar and an
 * accept never cross.
 */
export async function acceptInvite(
  me: InviteMember,
  requestId: string,
  deps: { database?: Database; now?: () => Date } = {}
): Promise<{ otherMemberId: string }> {
  const database = deps.database ?? db;
  const now = deps.now ?? (() => new Date());
  // What a browser sent: anything that isn't an invite's id names none.
  if (typeof requestId !== "string" || !INVITE_ID.test(requestId))
    throw UNAVAILABLE();
  return database.transaction(async (tx) => {
    const [found] = await tx
      .select({
        fromUserId: connectionRequests.fromUserId,
        senderXUserId: users.xUserId,
        senderTokenNumber: users.tokenNumber,
      })
      .from(connectionRequests)
      .innerJoin(users, eq(users.id, connectionRequests.fromUserId))
      .where(
        and(
          eq(connectionRequests.id, requestId),
          eq(connectionRequests.toXUserId, me.xUserId),
          isNull(users.barredAt)
        )
      )
      .limit(1);
    if (!found) throw UNAVAILABLE();
    // An invite sent before its receiver signed up, to an account whose
    // number then came from the other side of the line (`isTrialAccount`).
    // Both have signed up by now, so their numbers say it.
    const [mine] = await tx
      .select({ tokenNumber: users.tokenNumber })
      .from(users)
      .where(eq(users.id, me.id))
      .limit(1);
    if (
      !mine ||
      isTrialTokenNumber(mine.tokenNumber) !==
        isTrialTokenNumber(found.senderTokenNumber)
    )
      throw UNAVAILABLE();
    await lockPair(tx, me.xUserId, found.senderXUserId);

    // Read again under the lock: it may have been accepted meanwhile.
    const [request] = await tx
      .select({
        id: connectionRequests.id,
        fromUserId: connectionRequests.fromUserId,
      })
      .from(connectionRequests)
      .where(
        and(
          eq(connectionRequests.id, requestId),
          eq(connectionRequests.toXUserId, me.xUserId),
          eq(connectionRequests.status, "pending")
        )
      )
      .for("update")
      .limit(1);
    if (!request) throw UNAVAILABLE();
    // The sender's bar, under their row's lock (member-bar.ts takes it too).
    const [sender] = await tx
      .select({ barredAt: users.barredAt })
      .from(users)
      .where(eq(users.id, request.fromUserId))
      .for("share")
      .limit(1);
    if (!sender || sender.barredAt) throw UNAVAILABLE();

    const at = now();
    await tx
      .insert(connections)
      .values({
        ...orderedPair(me.id, request.fromUserId),
        requestId: request.id,
        createdAt: at,
      })
      .onConflictDoNothing();
    // This invite, and anything else still open between the two.
    await tx
      .update(connectionRequests)
      .set({ status: "accepted", respondedAt: at })
      .where(
        and(
          inArray(connectionRequests.status, [...OPEN]),
          or(
            eq(connectionRequests.id, request.id),
            and(
              eq(connectionRequests.fromUserId, request.fromUserId),
              eq(connectionRequests.toXUserId, me.xUserId)
            ),
            and(
              eq(connectionRequests.fromUserId, me.id),
              eq(connectionRequests.toXUserId, found.senderXUserId)
            )
          )
        )
      );
    return { otherMemberId: request.fromUserId };
  });
}

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** A list's size as asked for: a whole number between one page and the most rows. */
export function listSize(asked: number): number {
  if (!Number.isSafeInteger(asked) || asked < CONNECTIONS_PAGE)
    return CONNECTIONS_PAGE;
  return Math.min(asked, CONNECTIONS_MAX_ROWS);
}

/** X serves 48 px avatars by default ("_normal."): the larger one. */
function largerAvatar(url: string | null): string | null {
  return url ? url.replace("_normal.", "_200x200.") : null;
}

/** What a page may show of a member to someone they invited or are connected with: written out field by field. */
function personOf(member: {
  tokenNumber: number;
  xHandle: string;
  benchHandle: string | null;
  name: string | null;
  xName: string | null;
  xAvatarUrl: string | null;
}): ConnectionsPerson {
  return {
    tokenNumber: member.tokenNumber,
    xHandle: member.xHandle,
    benchHandle: member.benchHandle,
    name: member.name ?? member.xName,
    avatarUrl: largerAvatar(member.xAvatarUrl),
  };
}

/** What an invite shows of its sender to the person invited: who they are, nothing of their token. */
function senderOf(member: {
  xHandle: string;
  name: string | null;
  xName: string | null;
  xAvatarUrl: string | null;
}): InviteSender {
  return {
    xHandle: member.xHandle,
    name: member.name ?? member.xName,
    avatarUrl: largerAvatar(member.xAvatarUrl),
  };
}

/**
 * What the Connections page lists for `me`: the newest rows of each list,
 * as many as `limits` asks for, and each list's full size.
 *
 * An invite shows who sent it to the invited person, and nothing of the
 * sender's token: not its number, where it stands, what it is trusted with
 * or whether it was pulled (decided 2026-11-27,
 * docs/connections-and-approvals.md, section 1, item 2). Whose token it is
 * shows once the two are connected. A phase-1 invite that was ignored still
 * waits from its sender's side and is listed there; to the invited person
 * it shows nothing. Nor does one from a sender Bench barred (N-26).
 *
 * A connection who has said, less than 3 days before `now`, that they are
 * closing their trusted sale soon carries until when that shows
 * (closing-soon.ts; docs/creator-withdrawal-model.md, Closing the trusted
 * sale, rule 7), and comes first in their list, so that the green circle
 * their mail speaks of is on the first page whatever the list's length.
 * Only connections' rows do: an invite's sender isn't one.
 */
export async function connectionsOverview(
  me: InviteMember,
  limits: ConnectionsLimits,
  database: Database = db,
  now: Date = new Date()
): Promise<ConnectionsOverview> {
  const sender = aliasedTable(users, "sender");
  const other = aliasedTable(users, "other");
  const person = (table: typeof sender) => ({
    tokenNumber: table.tokenNumber,
    xHandle: table.xHandle,
    benchHandle: table.benchHandle,
    name: table.name,
    xName: table.xName,
    xAvatarUrl: table.xAvatarUrl,
  });

  // A barred sender's invite isn't listed (it can't be accepted).
  const receivedWhere = and(
    eq(connectionRequests.toXUserId, me.xUserId),
    eq(connectionRequests.status, "pending"),
    isNull(sender.barredAt)
  );
  const sentWhere = and(
    eq(connectionRequests.fromUserId, me.id),
    inArray(connectionRequests.status, [...OPEN])
  );
  const connectedWhere = or(
    eq(connections.userAId, me.id),
    eq(connections.userBId, me.id)
  );

  const [
    received,
    sent,
    connected,
    [receivedTotal],
    [sentTotal],
    [connectedTotal],
  ] = await Promise.all([
    database
      .select({
        requestId: connectionRequests.id,
        createdAt: connectionRequests.createdAt,
        // Who they are, and not their token's number.
        from: {
          xHandle: sender.xHandle,
          name: sender.name,
          xName: sender.xName,
          xAvatarUrl: sender.xAvatarUrl,
        },
      })
      .from(connectionRequests)
      .innerJoin(sender, eq(sender.id, connectionRequests.fromUserId))
      .where(receivedWhere)
      .orderBy(desc(connectionRequests.createdAt), desc(connectionRequests.id))
      .limit(listSize(limits.received)),
    database
      .select({
        requestId: connectionRequests.id,
        createdAt: connectionRequests.createdAt,
        xHandle: connectionRequests.toXHandle,
        name: connectionRequests.toXName,
        avatarUrl: connectionRequests.toXAvatarUrl,
      })
      .from(connectionRequests)
      .where(sentWhere)
      .orderBy(desc(connectionRequests.createdAt), desc(connectionRequests.id))
      .limit(listSize(limits.sent)),
    database
      .select({
        createdAt: connections.createdAt,
        person: person(other),
        closingSoonAt: closingSoon.activatedAt,
      })
      .from(connections)
      .innerJoin(
        other,
        or(
          and(
            eq(connections.userAId, me.id),
            eq(other.id, connections.userBId)
          ),
          and(eq(connections.userBId, me.id), eq(other.id, connections.userAId))
        )
      )
      // Only a signal that is still active: one that has ended says nothing.
      .leftJoin(
        closingSoon,
        and(
          eq(closingSoon.userId, other.id),
          gt(
            closingSoon.activatedAt,
            new Date(now.getTime() - CLOSING_SOON_SECONDS * 1000)
          )
        )
      )
      .where(connectedWhere)
      .orderBy(
        // Those whose signal shows first, then the newest.
        desc(sql`${closingSoon.activatedAt} is not null`),
        desc(connections.createdAt),
        desc(connections.requestId)
      )
      .limit(listSize(limits.connected)),
    database
      .select({ total: count() })
      .from(connectionRequests)
      .innerJoin(sender, eq(sender.id, connectionRequests.fromUserId))
      .where(receivedWhere),
    database
      .select({ total: count() })
      .from(connectionRequests)
      .where(sentWhere),
    database.select({ total: count() }).from(connections).where(connectedWhere),
  ]);

  return {
    totals: {
      received: receivedTotal?.total ?? 0,
      sent: sentTotal?.total ?? 0,
      connected: connectedTotal?.total ?? 0,
    },
    received: received.map((row) => ({
      requestId: row.requestId,
      at: seconds(row.createdAt),
      from: senderOf(row.from),
    })),
    sent: sent.map((row) => ({
      requestId: row.requestId,
      at: seconds(row.createdAt),
      to: {
        xHandle: row.xHandle,
        name: row.name,
        avatarUrl: largerAvatar(row.avatarUrl),
      },
    })),
    connected: connected.map((row) => ({
      at: seconds(row.createdAt),
      person: personOf(row.person),
      closingSoonUntil: row.closingSoonAt
        ? endSeconds(signalEnd(row.closingSoonAt))
        : null,
    })),
  };
}
