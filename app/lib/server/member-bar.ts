import "server-only";
import { pendingSignIns, sessions, users } from "@bench-network/db";
import { and, count, eq, isNotNull } from "drizzle-orm";
import { db, type Database } from "./db";
import { MEMBER_ID } from "./member-sql";
import { endMemberSessions } from "./session-epochs";
import { withTurnkeyMember } from "./turnkey-alerts";
import type { TurnkeyApi } from "./turnkey-server";
import { memberWalletDetails } from "./wallets";

/**
 * Barring a member (decided 2026-11-27: build it, admin only; the second
 * review's H-02), run by scripts/bar-member.ts. A barred member:
 *
 * - can't sign in: the X step refuses them, and so does the passkey's step
 *   right before Turnkey is asked for a session (x-sign-in.ts);
 * - has no Bench session that counts (session.ts): theirs are deleted here,
 *   and one made in the moment of the bar is refused anyway;
 * - loses the sign-in steps they had open, a lost passkey's request among
 *   them;
 * - takes no new deposits into their own trusted sale: no approval is given
 *   for a barred owner's token (`isMemberBarred`, for the deposit's checks
 *   in trusted-sale-access.ts), while their depositors can still take their
 *   SOL back (the verification round's N-26);
 * - can't be connected with through an invite they sent before the bar: it
 *   reads as no longer available, and it isn't listed (invites.ts);
 * - and their signing sessions at Turnkey are deleted, with the parent
 *   organization's key, where Turnkey lets that key do so. Turnkey's docs
 *   say the parent key alone can't act inside a member's sub-organization
 *   (it reads there, and starts logins); so the result says whether Turnkey
 *   took the deletion, and if not, how many live sessions are left and when
 *   the last one ends (at most 30 days on). Until then such a session can
 *   still sign at Turnkey, the wallet's own transactions, without Bench.
 *
 * Lifting the bar lets the member sign in again; nothing else comes back: a
 * session or sign-in step written in the moment of the bar is deleted then.
 * What is written is `users.barred_at` and the deletions; what is said
 * names the member by internal id and counts, never a wallet, a
 * sub-organization, a key or an X account.
 */

export type BarTurnkey = Pick<TurnkeyApi, "getUsers" | "deleteApiKeys">;

export type BarDependencies = {
  database: Database;
  /** Turnkey with the parent organization's key; null where there is none to ask (the fake organization). */
  turnkey: BarTurnkey | null;
  now(): Date;
};

/** What became of the member's sessions at Turnkey. */
export type TurnkeyOutcome =
  /** Not asked: no Turnkey here, or the member has no wallet yet. */
  | { kind: "not_asked"; why: "no_turnkey" | "no_wallet" }
  /** No live session was there. */
  | { kind: "none" }
  /** Turnkey deleted them: `keys` live sessions. */
  | { kind: "ended"; keys: number }
  /** Turnkey refused, or couldn't be read: what is left, and Turnkey's words with every id masked. */
  | {
      kind: "refused";
      liveKeys: number | null;
      lastEndsAt: Date | null;
      said: string;
    };

export type BarResult = {
  memberId: string;
  barredAt: Date;
  /** Whether the member was barred before this run, since `barredAt`. */
  alreadyBarred: boolean;
  benchSessionsEnded: number;
  signInStepsEnded: number;
  turnkey: TurnkeyOutcome;
};

/**
 * Whether Bench barred the member `memberId` (an id that isn't a member's
 * is no barred member). For the checks that turn a barred member's sale and
 * invites away (the verification round's N-26). Reads the row as it is now;
 * a bar that comes after counts from the next read.
 */
export async function isMemberBarred(
  memberId: string,
  database: Database = db
): Promise<boolean> {
  if (!MEMBER_ID.test(memberId)) return false;
  const [barred] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, memberId), isNotNull(users.barredAt)))
    .limit(1);
  return Boolean(barred);
}

export class NoSuchMemberError extends Error {
  constructor() {
    super("No member has that id");
    this.name = "NoSuchMemberError";
  }
}

/** Turnkey's words without anything that names an organization, a user, a key or a wallet. */
export function masked(text: string): string {
  return text
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      "<id>"
    )
    .replace(/\b0[23][0-9a-f]{64}\b/gi, "<key>")
    .replace(/\b[0-9a-f]{40,}\b/gi, "<hex>")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, "<address>")
    .slice(0, 200);
}

type ListedKey = {
  apiKeyId?: string;
  expirationSeconds?: string | null;
  createdAt?: { seconds?: string | number | null } | null;
};

/** The live keys of a listing, with when each ends; a key whose end isn't said counts as live, without an end. */
function liveKeys(
  keys: readonly ListedKey[],
  now: number
): { id: string; endsAt: number | null }[] {
  return keys.flatMap((key) => {
    if (!key.apiKeyId) return [];
    const lifetime = Number(key.expirationSeconds);
    const created = Number(key.createdAt?.seconds);
    const endsAt =
      Number.isFinite(lifetime) &&
      lifetime > 0 &&
      Number.isFinite(created) &&
      created > 0
        ? (created + lifetime) * 1000
        : null;
    return endsAt !== null && endsAt <= now
      ? []
      : [{ id: key.apiKeyId, endsAt }];
  });
}

/** The member's sessions at Turnkey: read, then deleted with the parent key where Turnkey takes it. */
async function endTurnkeySessions(
  turnkey: BarTurnkey,
  organizationId: string,
  now: Date,
  dryRun: boolean
): Promise<TurnkeyOutcome> {
  let user: { userId?: string; apiKeys?: readonly ListedKey[] } | undefined;
  try {
    const { users: listed } = await turnkey.getUsers({ organizationId });
    if ((listed ?? []).length !== 1)
      return {
        kind: "refused",
        liveKeys: null,
        lastEndsAt: null,
        said: "the sub-organization doesn't have exactly one user",
      };
    user = listed[0] as typeof user;
  } catch (error) {
    return {
      kind: "refused",
      liveKeys: null,
      lastEndsAt: null,
      said: masked(error instanceof Error ? error.message : String(error)),
    };
  }
  const live = liveKeys(user?.apiKeys ?? [], now.getTime());
  if (live.length === 0) return { kind: "none" };
  const ends = live.map((key) => key.endsAt);
  const lastEndsAt = ends.includes(null)
    ? null
    : new Date(Math.max(...(ends as number[])));
  if (dryRun)
    return {
      kind: "refused",
      liveKeys: live.length,
      lastEndsAt,
      said: "not asked: a dry run",
    };
  try {
    await turnkey.deleteApiKeys({
      organizationId,
      userId: user?.userId ?? "",
      apiKeyIds: live.map((key) => key.id),
    });
    return { kind: "ended", keys: live.length };
  } catch (error) {
    return {
      kind: "refused",
      liveKeys: live.length,
      lastEndsAt,
      said: masked(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * Bars a member: `barred_at` set (kept if it was), their Bench sessions and
 * open sign-in steps deleted, in one transaction under their row's lock;
 * then their Turnkey sessions. `dryRun` counts and reads, and changes
 * nothing.
 */
export async function barMember(
  deps: BarDependencies,
  memberId: string,
  { dryRun = false }: { dryRun?: boolean } = {}
): Promise<BarResult> {
  if (!MEMBER_ID.test(memberId)) throw new NoSuchMemberError();
  const now = deps.now();
  const here = await deps.database.transaction(async (tx) => {
    const [member] = await tx
      .select({ barredAt: users.barredAt })
      .from(users)
      .where(eq(users.id, memberId))
      .for("update")
      .limit(1);
    if (!member) throw new NoSuchMemberError();
    if (dryRun) {
      const [{ total: benchSessions }] = await tx
        .select({ total: count() })
        .from(sessions)
        .where(eq(sessions.userId, memberId));
      const [{ total: steps }] = await tx
        .select({ total: count() })
        .from(pendingSignIns)
        .where(eq(pendingSignIns.userId, memberId));
      return {
        barredAt: member.barredAt ?? now,
        alreadyBarred: member.barredAt !== null,
        benchSessions,
        steps,
      };
    }
    // Under the row's lock: a bar already there keeps its time.
    const barredAt = member.barredAt ?? now;
    if (member.barredAt === null)
      await tx.update(users).set({ barredAt }).where(eq(users.id, memberId));
    // Every session ends, and the member's session epoch moves on, so no
    // copy of an ended row opens anything (session.ts; the verification
    // round's N-24).
    const ended = await endMemberSessions(tx, memberId);
    const steps = await tx
      .delete(pendingSignIns)
      .where(eq(pendingSignIns.userId, memberId))
      .returning({ id: pendingSignIns.id });
    return {
      barredAt,
      alreadyBarred: member.barredAt !== null,
      benchSessions: ended,
      steps: steps.length,
    };
  });
  let turnkey: TurnkeyOutcome;
  if (!deps.turnkey) turnkey = { kind: "not_asked", why: "no_turnkey" };
  else {
    // In memory only: the sub-organization is never said.
    const wallet = await memberWalletDetails(memberId, deps.database);
    const client = deps.turnkey;
    turnkey = wallet
      ? await withTurnkeyMember(
          {
            memberId,
            subOrganizationId: wallet.turnkeySubOrganizationId,
          },
          () =>
            endTurnkeySessions(
              client,
              wallet.turnkeySubOrganizationId,
              now,
              dryRun
            )
        )
      : { kind: "not_asked", why: "no_wallet" };
  }
  return {
    memberId,
    barredAt: here.barredAt,
    alreadyBarred: here.alreadyBarred,
    benchSessionsEnded: here.benchSessions,
    signInStepsEnded: here.steps,
    turnkey,
  };
}

export type LiftResult = {
  memberId: string;
  wasBarred: boolean;
  /** What was written in the moment of the bar, after its deletions: ended now. */
  benchSessionsEnded: number;
  signInStepsEnded: number;
};

/**
 * Lifts a member's bar: they can sign in again, afresh. A session or a
 * sign-in step written in the moment of the bar, after its deletions, was
 * held off by the bar alone: it is deleted with the bar, in the same
 * transaction, so it doesn't count again. A member who wasn't barred keeps
 * everything.
 */
export async function liftBar(
  database: Database,
  memberId: string
): Promise<LiftResult> {
  if (!MEMBER_ID.test(memberId)) throw new NoSuchMemberError();
  return database.transaction(async (tx) => {
    const [member] = await tx
      .select({ barredAt: users.barredAt })
      .from(users)
      .where(eq(users.id, memberId))
      .for("update")
      .limit(1);
    if (!member) throw new NoSuchMemberError();
    if (member.barredAt === null)
      return {
        memberId,
        wasBarred: false,
        benchSessionsEnded: 0,
        signInStepsEnded: 0,
      };
    await tx
      .update(users)
      .set({ barredAt: null })
      .where(eq(users.id, memberId));
    // Every session ends, and the member's session epoch moves on, so no
    // copy of an ended row opens anything (session.ts; the verification
    // round's N-24).
    const ended = await endMemberSessions(tx, memberId);
    const steps = await tx
      .delete(pendingSignIns)
      .where(eq(pendingSignIns.userId, memberId))
      .returning({ id: pendingSignIns.id });
    return {
      memberId,
      wasBarred: true,
      benchSessionsEnded: ended,
      signInStepsEnded: steps.length,
    };
  });
}

/** What the script prints of a bar: the member's id, counts and Turnkey's outcome. */
export function barReport(result: BarResult, dryRun: boolean): string[] {
  const lines = [
    dryRun
      ? `[bar] ${result.memberId}: a dry run, nothing changed${result.alreadyBarred ? ` (barred since ${result.barredAt.toISOString()})` : ""}`
      : `[bar] ${result.memberId}: barred ${result.alreadyBarred ? "since" : "at"} ${result.barredAt.toISOString()}`,
    `[bar] Bench sessions ${dryRun ? "to end" : "ended"}: ${result.benchSessionsEnded}; sign-in steps ${dryRun ? "to end" : "ended"}: ${result.signInStepsEnded}`,
  ];
  const outcome = result.turnkey;
  switch (outcome.kind) {
    case "not_asked":
      lines.push(
        outcome.why === "no_wallet"
          ? "[bar] Turnkey: not asked, the member has no wallet"
          : "[bar] Turnkey: not asked, there is no Turnkey organization here"
      );
      break;
    case "none":
      lines.push("[bar] Turnkey: no live signing session");
      break;
    case "ended":
      lines.push(
        `[bar] Turnkey: ${outcome.keys} live signing session(s) deleted with the parent key`
      );
      break;
    case "refused":
      lines.push(
        `[bar] Turnkey: ${outcome.liveKeys ?? "an unknown number of"} live signing session(s) left${
          outcome.liveKeys
            ? outcome.lastEndsAt
              ? `, the last ending ${outcome.lastEndsAt.toISOString()}`
              : ", one without a known end"
            : ""
        }; ${outcome.said}`
      );
  }
  return lines;
}
