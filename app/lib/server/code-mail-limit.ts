import "server-only";
import { createRateLimiter, monotonicNow } from "./rate-limit";

/**
 * How many mails with a sign-up code go out, per server instance (in
 * memory, like every limit here).
 *
 * A member's own limit (onboarding-runtime.ts) bounds what one X account
 * can ask for. It doesn't bound what many accounts can do together: aim
 * their forms at one mailbox, or use up Bench's mail plan with made-up
 * addresses, after which nobody could sign up. So two more counts stand in
 * front of the mailer:
 *
 * - **per address** (compared without its case): 5 in an hour, whoever
 *   asks;
 * - **in all:** 200 in an hour (the verification round's N-06; it was
 *   1,000). Every server together also stops at the day's cap of codes,
 *   counted in the database (mail-caps.ts: 2,000 a day by default); this
 *   one keeps a burst from taking a day's room in an hour, at about 4,800
 *   a day per server at the most.
 *
 * A mail that is held back counts as one that didn't go out: the member
 * reads that it couldn't be sent, and the code is taken back
 * (onboarding.ts: startSignUp). Only a mail that is about to be sent is
 * counted: a form that was refused before that costs nothing here.
 *
 * Nothing of an address is logged or leaves this module: the counts are
 * kept under the address itself, in memory, for an hour.
 */

const HOUR = 60 * 60_000;

export const CODE_MAIL_LIMITS = {
  perAddress: { limit: 5, windowMs: HOUR },
  inAll: { limit: 200, windowMs: HOUR },
};

/** Whether a mail with a code may go out now, or which count holds it back. */
export type CodeMailVerdict = "ok" | "address_limit" | "overall_limit";

/**
 * A counter of code mails. `allow(address)` counts one mail to `address`
 * and says whether it may go.
 */
export function createCodeMailLimit(
  limits: {
    perAddress: { limit: number; windowMs: number };
    inAll: { limit: number; windowMs: number };
  } = CODE_MAIL_LIMITS,
  now: () => number = monotonicNow
): (address: string) => CodeMailVerdict {
  const perAddress = createRateLimiter(
    limits.perAddress.limit,
    limits.perAddress.windowMs,
    now
  );
  const inAll = createRateLimiter(
    limits.inAll.limit,
    limits.inAll.windowMs,
    now
  );
  return (address) => {
    // The address's own count first: a mailbox that is full for the hour
    // takes nothing from what everyone shares.
    if (!perAddress(address.trim().toLowerCase())) return "address_limit";
    return inAll("all") ? "ok" : "overall_limit";
  };
}

/** This server's count for the sign-up and a change of address. */
const count = createCodeMailLimit();
/**
 * A lost passkey's codes have their own: anyone could otherwise use up an
 * address's hour by starting a sign-up with it, and keep its member from
 * the code that replaces their passkey. Those codes are also limited per
 * member in the database (passkey-flows.ts).
 */
const signInCount = createCodeMailLimit();

/**
 * Whether one more mail with a code may go to `address` now. Asking
 * counts. A mail that is held back is logged as a fixed line under the
 * caller's own word (`[onboarding]` for the sign-up, `[settings]` for a
 * change of address, `[sign-in]` for a lost passkey's code), naming the
 * count and nothing else; held back by the count for all, it is a mail
 * that wasn't sent for everyone, so the line starts with the mail alert's
 * prefix (mailer.ts: MAIL_ALERT_PREFIX).
 */
export function allowCodeMail(
  address: string,
  caller: "onboarding" | "settings" | "sign-in"
): boolean {
  const verdict = (caller === "sign-in" ? signInCount : count)(address);
  if (verdict === "ok") return true;
  console.error(
    `${verdict === "overall_limit" ? "[mail-alert] " : ""}[${caller}] code mail held back: ${verdict}`
  );
  return false;
}
