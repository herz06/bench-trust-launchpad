import "server-only";
import { users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { passkeyReplacementMail, type Mail, type Mailer } from "./mailer";
import { isMemberId } from "./onboarding";
import { serverMailer } from "./outside-runtime";
import { noticeAddress, provenEmail } from "./proven-email";
import {
  followSentChange,
  type FollowOutcome,
  type SentPullKeyChange,
} from "./pull-key-relay";
import { createRelayRpc } from "./relay-rpc";

/**
 * The mail that tells a member that a replacement of their pull key was
 * started (docs/connections-and-approvals.md, Wallet authority 4: "Bench
 * emails the member when one starts").
 *
 * A replacement needs no registered key, which is its point: it is for an
 * owner whose sign-in passkey was replaced (one per member since
 * 2026-11-28), so their pull key, the old passkey, follows it. It needs the
 * wallet and, since 2026-11-26, Bench's approval of the new key, which
 * Bench gives only for the member's sign-in passkey. That says which row is
 * on the account, not who holds the passkey: whoever has the member's X
 * login and their sign-in passkey (a synced one in a passkey manager taken
 * over, an unlocked second device) can be approved too (the second
 * review's H-06). It takes effect only after 7 days, and the pull key still
 * held can stop it: the mail is what lets the member know in time. So it
 * goes out twice:
 *
 * - **When Bench approves it** (`approving`, from POST
 *   /api/pull-keys/approval), before the approval is signed: every
 *   replacement needs that approval, so this one goes out whether the
 *   replacement is then sent through Bench's relay or not. Nothing is
 *   signed unless it went out.
 * - **Once it has landed through Bench's relay** (`landed`, `unconfirmed`),
 *   as before.
 *
 * - **The approval's mail goes to the member's proven address alone**
 *   (proven-email.ts: one Bench's own code confirmed, its MAC holding; the
 *   verification round's N-04 and N-22, kept by the re-check round's 01-5):
 *   Bench approves no replacement unless the member was told of it where
 *   only they read, and an address on file Bench hasn't proven may be one a
 *   writer of the database put there. A member without a proven address,
 *   or who hasn't finished signing up, gets no mail, and Bench approves no
 *   replacement for them (pull-key-approval.ts: `no_address`).
 * - **The mail once one has landed** goes to the proven address, or, where
 *   Bench proved none, to the address on file, confirmed or not: it
 *   carries no code and approves nothing (the follow-up round's F-H003-V1
 *   and 02-5). Neither ever goes to an address a change waits for.
 * - Where the relay saw it land, the mail goes out after the answer
 *   (`landed`).
 * - Where the relay handed it to the RPC and didn't see it land in its time
 *   (`send_failed` after the send, `not_confirmed`), it may still land. A
 *   watch after the answer follows it until it has landed or its blockhash
 *   has run out, about two minutes at the most (pull-key-relay.ts:
 *   followSentChange), and the mail goes out if it landed (`unconfirmed`).
 * - Both run after the answer (`after`, Next's, from the route) and can't
 *   fail the request: whether the replacement happened doesn't depend on
 *   them.
 * - Logs are fixed lines: never the member, the wallet, the address or an
 *   error's text (an RPC's can name its URL, which may carry an API key).
 */

export type PasskeyReplacementNotice = {
  /** A replacement the relay saw land: the member is mailed once the answer is out. */
  landed(memberId: string): void;
  /** A replacement the relay handed on without seeing it land: followed once the answer is out, and the member mailed if it lands. */
  unconfirmed(memberId: string, change: SentPullKeyChange): void;
  /**
   * A replacement Bench is about to approve: the member is mailed now, at
   * their proven address, and told whether it went out. "no_address" for a
   * member without one, and nothing is mailed; "failed" when it didn't go
   * out, or the address couldn't be read. Never throws.
   */
  approving(memberId: string): Promise<"sent" | "no_address" | "failed">;
};

/** What a watch that ends without a mail logs, by how it ended. */
const UNMAILED: Record<Exclude<FollowOutcome, "landed">, string> = {
  failed_on_chain: "[pull-keys] replacement watch: failed on chain",
  expired: "[pull-keys] replacement watch: expired",
  unknown: "[pull-keys] replacement watch: gave up",
};

export function createPasskeyReplacementNotice(parts: {
  /** Next's `after`: runs a task once the answer is out. */
  after(task: () => Promise<void>): void;
  /** Where the notice of a replacement that landed goes (`replacementNoticeAddress`); null if nowhere. */
  emailOf(memberId: string): Promise<string | null>;
  /** Where an approval's mail goes: the proven address alone (`replacementApprovalAddress`); null if none. */
  provenEmailOf(memberId: string): Promise<string | null>;
  mailer(): Promise<Mailer>;
  /** The mail for an address. */
  mail(to: string): Mail;
  /** Follows a replacement that may still land to where it ends (pull-key-relay.ts: followSentChange). */
  follow(change: SentPullKeyChange): Promise<FollowOutcome>;
}): PasskeyReplacementNotice {
  async function mailMember(memberId: string) {
    try {
      const to = await parts.emailOf(memberId);
      if (!to) {
        console.error("[pull-keys] replacement notice: no address");
        return;
      }
      // `send` never throws and logs its own failures, without the address.
      await (await parts.mailer()).send(parts.mail(to));
    } catch {
      console.error("[pull-keys] replacement notice: failed");
    }
  }

  /** An approval's mail, now, to the proven address alone, answering how it went. */
  async function mailMemberNow(
    memberId: string
  ): Promise<"sent" | "no_address" | "failed"> {
    let to: string | null;
    try {
      to = await parts.provenEmailOf(memberId);
    } catch {
      console.error("[pull-keys] replacement notice: failed");
      return "failed";
    }
    if (!to) return "no_address";
    try {
      // `send` never throws and logs its own failures, without the address.
      if (await (await parts.mailer()).send(parts.mail(to))) return "sent";
    } catch {
      // A mailer that threw anyway sent nothing.
    }
    console.error("[pull-keys] replacement notice: not sent");
    return "failed";
  }

  return {
    approving: mailMemberNow,
    landed: (memberId) => parts.after(() => mailMember(memberId)),
    unconfirmed: (memberId, change) =>
      parts.after(async () => {
        let outcome: FollowOutcome;
        try {
          outcome = await parts.follow(change);
        } catch {
          outcome = "unknown";
        }
        if (outcome === "landed") await mailMember(memberId);
        else console.error(UNMAILED[outcome]);
      }),
  };
}

/**
 * The address columns of a member who has finished signing up; null for
 * one who hasn't (the address their row may hold is the sign-up's to
 * confirm), or who isn't there. A database that can't be read throws.
 */
async function addressColumnsOf(memberId: string, database: Database) {
  if (!isMemberId(memberId)) return null;
  const [row] = await database
    .select({
      onboardedAt: users.onboardedAt,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      emailMac: users.emailMac,
      emailEpoch: users.emailEpoch,
    })
    .from(users)
    .where(eq(users.id, memberId))
    .limit(1);
  return row && row.onboardedAt !== null ? row : null;
}

/**
 * Where the mail of a replacement that landed goes: the member's proven
 * address, or, where Bench proved none, the address on file
 * (proven-email.ts: noticeAddress), never one a change of address waits for
 * (`pending_email`). null for a member who has no address at all, who
 * hasn't finished signing up, or who isn't there. A database that can't be
 * read throws.
 */
export async function replacementNoticeAddress(
  memberId: string,
  database: Database = db
): Promise<string | null> {
  const row = await addressColumnsOf(memberId, database);
  return row ? noticeAddress(memberId, row) : null;
}

/**
 * Where the mail of a replacement Bench is about to approve goes: the
 * member's proven address alone (proven-email.ts: provenEmail; the
 * verification round's N-22, kept by the re-check round's 01-5). null for a
 * member without one, an address on file Bench hasn't proven included, who
 * hasn't finished signing up, or who isn't there: Bench then approves no
 * replacement. A database that can't be read throws.
 */
export async function replacementApprovalAddress(
  memberId: string,
  database: Database = db
): Promise<string | null> {
  const row = await addressColumnsOf(memberId, database);
  return row ? provenEmail(memberId, row) : null;
}

/**
 * This server's notice: the member's address from the database, Bench's
 * mailer, the mail's link to the Settings page under Bench's own address,
 * and the server's RPC for the watch. A test passes its own database.
 */
export function passkeyReplacementNotice(
  after: (task: () => Promise<void>) => void,
  on: { database?: Database } = {}
): PasskeyReplacementNotice {
  return createPasskeyReplacementNotice({
    after,
    emailOf: (memberId) => replacementNoticeAddress(memberId, on.database),
    provenEmailOf: (memberId) =>
      replacementApprovalAddress(memberId, on.database),
    mailer: serverMailer,
    mail: (to) => passkeyReplacementMail({ to, appUrl: serverEnv.APP_ORIGIN }),
    follow: (change) =>
      followSentChange(change, createRelayRpc(serverEnv.SOLANA_RPC_URL)),
  });
}
