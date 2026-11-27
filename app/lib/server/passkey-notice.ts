import "server-only";
import { accountSettings, SettingsError } from "./account-settings";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { passkeyReplacementMail, type Mail, type Mailer } from "./mailer";
import { serverMailer } from "./outside-runtime";
import {
  followSentChange,
  type FollowOutcome,
  type SentPullKeyChange,
} from "./pull-key-relay";
import { createRelayRpc } from "./relay-rpc";

/**
 * The mail that tells a member that a replacement of their passkeys was
 * started (docs/connections-and-approvals.md, Wallet authority 4: "Bench
 * emails the member when one starts").
 *
 * A replacement needs no registered passkey, which is its point: it is for
 * someone who lost every passkey. It needs the wallet and, since
 * 2026-11-26, Bench's approval of the new passkey, which Bench gives only
 * for one of the member's sign-in passkeys, so whoever starts one first
 * holds a sign-in passkey of the member's: their own, or one that replaced
 * theirs after its own 7 days. It takes effect only after 7 days, and any
 * passkey still held can stop it: the mail is what lets the member know in
 * time.
 *
 * - It goes out once the replacement has landed, to the member's confirmed
 *   address, never to one a change of address waits for. A member without
 *   one, or who hasn't finished signing up, gets none.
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
  /** The member's confirmed email address; null if they have none. */
  emailOf(memberId: string): Promise<string | null>;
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

  return {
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
 * Where the mail goes: the member's confirmed address (`email`), never one
 * a change of address waits for (`pendingEmail`). null for a member who has
 * none, who hasn't finished signing up (the address their row may hold is
 * the sign-up's to confirm), or who isn't there. A database that can't be
 * read throws.
 */
export async function replacementNoticeAddress(
  memberId: string,
  database: Database = db
): Promise<string | null> {
  try {
    return (
      (await accountSettings(memberId, new Date(), database))?.email ?? null
    );
  } catch (error) {
    if (error instanceof SettingsError && error.code === "not_set_up")
      return null;
    throw error;
  }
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
    mailer: serverMailer,
    mail: (to) => passkeyReplacementMail({ to, appUrl: serverEnv.APP_ORIGIN }),
    follow: (change) =>
      followSentChange(change, createRelayRpc(serverEnv.SOLANA_RPC_URL)),
  });
}
