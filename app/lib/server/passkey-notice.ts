import "server-only";
import { accountSettings } from "./account-settings";
import { serverEnv } from "./env";
import { passkeyReplacementMail, type Mail, type Mailer } from "./mailer";
import { serverMailer } from "./outside-runtime";

/**
 * The mail that tells a member that a replacement of their passkeys was
 * started (docs/connections-and-approvals.md, Wallet authority 4: "Bench
 * emails the member when one starts").
 *
 * A replacement needs the wallet alone, which is its point: it is for
 * someone who lost every passkey. So whoever holds a member's X account
 * can start one. It takes effect only after 7 days, and any passkey still
 * held can stop it: the mail is what lets the member know in time.
 *
 * - It goes out once the replacement has landed (the relay's route calls
 *   this then), to the member's confirmed address. A member without one
 *   gets none.
 * - It runs after the answer (`after`, Next's, from the route) and can't
 *   fail the request: the replacement has happened either way.
 * - Logs are fixed lines: never the member, the address or an error's text.
 */
export function createPasskeyReplacementNotice(parts: {
  /** Next's `after`: runs a task once the answer is out. */
  after(task: () => Promise<void>): void;
  /** The member's confirmed email address; null if they have none. */
  emailOf(memberId: string): Promise<string | null>;
  mailer(): Promise<Mailer>;
  /** The mail for an address. */
  mail(to: string): Mail;
}): (memberId: string) => void {
  return (memberId) =>
    parts.after(async () => {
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
    });
}

/** This server's notice: the member's address from the database, Bench's mailer, and the mail's link to Bench's own address. */
export function passkeyReplacementNotice(
  after: (task: () => Promise<void>) => void
): (memberId: string) => void {
  return createPasskeyReplacementNotice({
    after,
    emailOf: async (memberId) =>
      (await accountSettings(memberId, new Date()))?.email ?? null,
    mailer: serverMailer,
    mail: (to) => passkeyReplacementMail({ to, appUrl: serverEnv.APP_ORIGIN }),
  });
}
