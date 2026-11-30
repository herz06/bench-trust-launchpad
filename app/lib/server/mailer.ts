import "server-only";
import {
  isSecurityMailKind,
  laneOf,
  type MailKind,
  type MailLane,
  type SecurityMailKind,
} from "./mail-kinds";

/**
 * Bench's mails, sent through Resend: the code that confirms an email
 * address, and the notices that an invitation is waiting, that an account's
 * email address was changed, that a replacement of passkeys was started,
 * and that a connection is closing their trusted sale soon.
 *
 * - **`send` never throws.** A mail that didn't go out must not undo what
 *   led to it: the answer is true or false, and the caller decides what to
 *   tell the member.
 * - **Without a key nothing is sent.** A dev build then keeps the mail in
 *   its outbox (mail-outbox.dev.ts), where `GET /api/dev/mail` shows it;
 *   with no outbox either, `send` answers false. A key without a sender
 *   answers false too, outbox or not: that is a setting left half done, and
 *   it should show.
 * - **The key goes into the request's header and nowhere else, and a mail
 *   to Resend and nowhere else:** the request follows no redirect.
 * - **After a 429 the mail is tried once more,** after the wait Resend asks
 *   for, two seconds at the most: its limit counts requests per second, and
 *   a notice must not be lost because two mails went out together. A
 *   second 429 is a mail that wasn't sent.
 * - **The log says that a mail wasn't sent and why, never which mail.** One
 *   fixed line per failure (`[mail-alert] not sent: rejected 422`): a word of
 *   this module's and, where Resend answered, its status as a number. What
 *   Resend or the network said is dropped, since it could repeat the key,
 *   the address or the mail itself, and a mail can carry a code. Every
 *   such line starts with `[mail-alert]` (MAIL_ALERT_PREFIX), which the
 *   monitoring pages on (the verification round's N-06).
 * - **Two keys, by the mail's kind** (`createLaneMailer`; mail-kinds.ts):
 *   security mail through its own Resend key, everything else through the
 *   other, and each kind within its daily cap, counted for every server
 *   together (mail-caps.ts).
 * - **Many mails at once go through Resend's batch endpoint** (`sendEach`):
 *   up to 100 in a request, each its own mail to its own address, one
 *   request after the other, so a large fan-out takes few of the team's
 *   requests a second (10 by default) from the codes that go out meanwhile.
 *   Each batch follows the rules above, and a batch that wasn't sent is one
 *   fixed line with its size (`[mail] batch of 100 not sent: timeout`). A
 *   batch Resend refuses as invalid (400, 422) is sent again one mail at a
 *   time: one address it won't take then costs that mail alone, not the
 *   other 99 (Resend's docs name no way to take a batch's valid mails and
 *   leave its invalid ones).
 */

/** What every line about a mail that wasn't sent starts with: the monitoring's word (N-06). */
export const MAIL_ALERT_PREFIX = "[mail-alert]";

/** Resend's API for sending one mail. */
export const RESEND_EMAILS_URL = "https://api.resend.com/emails";
/** Resend's API for sending up to 100 mails in one request, each its own mail. */
export const RESEND_BATCH_URL = "https://api.resend.com/emails/batch";
/** The most mails one batch request carries: Resend's limit. */
export const MAIL_BATCH_SIZE = 100;

/** How long Resend gets to take a mail. */
export const MAIL_TIMEOUT_MS = 5_000;
/** How long Resend gets to take a batch of mails. */
export const MAIL_BATCH_TIMEOUT_MS = 10_000;
/** The wait after a 429 that names no usable one. */
export const MAIL_RETRY_WAIT_MS = 1_000;
/** The longest wait after a 429, whatever it asks for: someone is waiting for the answer. */
export const MAIL_RETRY_MAX_WAIT_MS = 2_000;

export type Mail = {
  to: string;
  subject: string;
  text: string;
  html: string;
  /**
   * What kind of mail it is (mail-kinds.ts): which key it goes through and
   * which daily cap it counts against. Without one it is a security notice
   * (`notice`).
   */
  kind?: MailKind;
};

export type Mailer = {
  /**
   * Sends one mail. True once Resend has taken it, or, where there is no
   * key and an outbox, once it is in the outbox. Never throws. Never logs
   * an address, a subject or a mail's text.
   */
  send(mail: Mail): Promise<boolean>;
};

/** A mailer that also sends many mails at once. */
export type BulkMailer = Mailer & {
  /**
   * Sends each mail as its own, through Resend's batch endpoint, up to 100
   * in a request and one request after the other. How many of them Resend
   * took, or, where there is no key and an outbox, the outbox kept. Never
   * throws. Never logs an address, a subject or a mail's text.
   */
  sendEach(mails: readonly Mail[]): Promise<number>;
};

/** Why a mail wasn't sent. Fixed words and a status: nothing of the mail, the request or the answer. */
type Failure =
  "not_configured" | "timeout" | "unreachable" | `rejected ${number}`;

/** Whether `error` is the request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** The answer's status as a number and nothing else, whatever answered. */
const statusOf = (response: Response) =>
  Number.isInteger(response.status) ? response.status : 0;

/** How long to wait after a 429: what it asks for if that is a time, two seconds at the most. */
function retryWaitMs(response: Response): number {
  const seconds = Number(response.headers?.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(Math.ceil(seconds * 1000), MAIL_RETRY_MAX_WAIT_MS)
    : MAIL_RETRY_WAIT_MS;
}

/** Unread, an answer would keep its connection busy. */
const drop = (response: Response) =>
  void response.body?.cancel().catch(() => {});

/** Notes that a mail wasn't sent, and answers so. */
function notSent(failure: Failure): false {
  console.error(`${MAIL_ALERT_PREFIX} not sent: ${failure}`);
  return false;
}

/** Notes that a batch of `size` mails wasn't sent, and answers so. */
const batchNotSent =
  (size: number) =>
  (failure: Failure): false => {
    console.error(`${MAIL_ALERT_PREFIX} batch of ${size} not sent: ${failure}`);
    return false;
  };

export function createMailer(deps: {
  /** Resend's API key; "" for none. */
  apiKey: string;
  /** Who the mails come from; "" for none. */
  from: string;
  /** Where a mail goes when there is no key: a dev build's outbox. null: nowhere, and `send` answers false. */
  outbox: { add(mail: Mail): void } | null;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Default: `MAIL_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Default: `MAIL_BATCH_TIMEOUT_MS`. */
  batchTimeoutMs?: number;
  /** Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}): BulkMailer {
  const { apiKey, from, outbox } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? MAIL_TIMEOUT_MS;
  const batchTimeoutMs = deps.batchTimeoutMs ?? MAIL_BATCH_TIMEOUT_MS;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  /** One request to Resend for one mail. */
  const post = (mail: Mail) =>
    fetchImpl(RESEND_EMAILS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      // Field by field: nothing else an object passed as a mail holds.
      body: JSON.stringify({
        from,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
      signal: AbortSignal.timeout(timeoutMs),
      // A redirect would carry the mail, and the key, to wherever it points.
      redirect: "error",
    });

  /** One request to Resend for a batch of mails, each its own: one address each. */
  const postBatch = (mails: readonly Mail[]) =>
    fetchImpl(RESEND_BATCH_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      // Field by field, as above.
      body: JSON.stringify(
        mails.map((mail) => ({
          from,
          to: [mail.to],
          subject: mail.subject,
          text: mail.text,
          html: mail.html,
        }))
      ),
      signal: AbortSignal.timeout(batchTimeoutMs),
      redirect: "error",
    });

  /**
   * A request, and once more after a 429: whether Resend took it, and the
   * status of its last answer. Rejects where fetch does; the caller turns
   * that into a fixed line.
   */
  async function answered(
    request: () => Promise<Response>
  ): Promise<{ ok: boolean; status: number }> {
    let response = await request();
    if (statusOf(response) === 429) {
      // Too many requests in this second: once more, a little later.
      const wait = retryWaitMs(response);
      drop(response);
      await sleep(wait);
      response = await request();
    }
    drop(response);
    return { ok: response.ok, status: statusOf(response) };
  }

  /** One mail (see `send`). Never throws. */
  async function sendOne(mail: Mail): Promise<boolean> {
    try {
      if (!apiKey) {
        if (!outbox) return notSent("not_configured");
        outbox.add(mail);
        return true;
      }
      if (!from) return notSent("not_configured");
      const { ok, status } = await answered(() => post(mail));
      return ok || notSent(`rejected ${status}`);
    } catch (error) {
      // No answer, or an outbox that failed. The error's text is dropped.
      return notSent(timedOut(error) ? "timeout" : "unreachable");
    }
  }

  /**
   * One batch, never more than `MAIL_BATCH_SIZE`: taken; refused as invalid
   * (400, 422), so that its mails can go one at a time; or not sent. Never
   * throws.
   */
  async function sendBatch(
    mails: readonly Mail[]
  ): Promise<"taken" | "invalid" | "failed"> {
    const failed = batchNotSent(mails.length);
    try {
      const { ok, status } = await answered(() => postBatch(mails));
      if (ok) return "taken";
      failed(`rejected ${status}`);
      return status === 400 || status === 422 ? "invalid" : "failed";
    } catch (error) {
      // No answer. The error's text is dropped.
      failed(timedOut(error) ? "timeout" : "unreachable");
      return "failed";
    }
  }

  return {
    send: sendOne,

    async sendEach(mails) {
      if (mails.length === 0) return 0;
      if (!apiKey) {
        if (!outbox) {
          notSent("not_configured");
          return 0;
        }
        let kept = 0;
        try {
          for (const mail of mails) {
            outbox.add(mail);
            kept += 1;
          }
        } catch {
          // An outbox that fails takes none of the rest either: one line.
          notSent("unreachable");
        }
        return kept;
      }
      if (!from) {
        notSent("not_configured");
        return 0;
      }
      let taken = 0;
      for (let start = 0; start < mails.length; start += MAIL_BATCH_SIZE) {
        const batch = mails.slice(start, start + MAIL_BATCH_SIZE);
        const sent = await sendBatch(batch);
        if (sent === "taken") taken += batch.length;
        // An address Resend won't take would cost the whole batch: its
        // mails go one at a time, so that it costs only its own.
        else if (sent === "invalid")
          for (const mail of batch) if (await sendOne(mail)) taken += 1;
      }
      return taken;
    },
  };
}

/** What a count for one mail to one address said: counted; its kind's cap for the day reached; the address's share of it used up. */
export type MailShareVerdict = "ok" | "cap" | "share";

/** How many mails of a kind may go now; mail-caps.ts counts them in the database. */
export type MailCounter = {
  /**
   * Counts up to `count` mails of `kind` for today, as far as its cap
   * leaves room, and answers how many that was (0 to `count`). Rejects
   * where the count can't be read.
   */
  take(kind: MailKind, count: number): Promise<number>;
  /**
   * Counts one mail of a security kind to `to` for today, where both its
   * kind's cap and the address's share of it (mail-kinds.ts:
   * MAIL_ADDRESS_SHARES) leave room, both at once or neither, and says
   * which held it back. Rejects where the count can't be read.
   */
  takeFor(kind: SecurityMailKind, to: string): Promise<MailShareVerdict>;
};

/** What starts a line about a mail held back by its address's share: one address's day, not everyone's, so no alert. */
const MAIL_SHARE_PREFIX = "[mail]";

/**
 * Bench's mailer: each mail through the key of its kind's lane
 * (mail-kinds.ts: security mail through its own, everything else through
 * the other), and only within its kind's daily cap (`caps`; none, no cap),
 * and a security mail only within its address's share of that cap (the
 * follow-up round's 05-2). A mail held back, or whose count can't be read,
 * isn't sent, and `send` answers false: one line with its kind, never which
 * mail or address. A cap reached, or a count that can't be read, stops a
 * kind for everyone, so its line has the alert's prefix; a share used up is
 * one address's matter (`[mail]`). Never throws.
 */
export function createLaneMailer(deps: {
  lanes: Record<MailLane, BulkMailer>;
  caps: MailCounter | null;
}): BulkMailer {
  const { lanes, caps } = deps;
  const kindOf = (mail: Mail): MailKind => mail.kind ?? "notice";
  /** How many of `count` mails of `kind` may go; each one held back is said, in one line. */
  async function room(kind: MailKind, count: number): Promise<number> {
    if (!caps) return count;
    let allowed: number;
    try {
      allowed = Math.max(0, Math.min(count, await caps.take(kind, count)));
    } catch {
      console.error(
        `${MAIL_ALERT_PREFIX} ${count === 1 ? "not sent" : `${count} not sent`}: the day's count can't be read (${kind})`
      );
      return 0;
    }
    if (allowed < count)
      console.error(
        `${MAIL_ALERT_PREFIX} ${count === 1 ? "not sent" : `${count - allowed} of ${count} not sent`}: the day's cap is reached (${kind})`
      );
    return allowed;
  }
  /** "not sent" for one mail; "2 of 5 not sent" for several. */
  const notSentOf = (held: number, of: number) =>
    of === 1 ? "not sent" : `${held} of ${of} not sent`;
  /**
   * The mails of a security kind that may go, each counted with its
   * address, in the order given; those held back are said in one line per
   * reason. A count that can't be read holds back the rest.
   */
  async function roomEach(
    kind: SecurityMailKind,
    mails: readonly Mail[]
  ): Promise<Mail[]> {
    if (!caps) return [...mails];
    const going: Mail[] = [];
    let capped = 0;
    let shared = 0;
    let unread = 0;
    for (const [index, mail] of mails.entries()) {
      let verdict: MailShareVerdict;
      try {
        verdict = await caps.takeFor(kind, mail.to);
      } catch {
        unread = mails.length - index;
        break;
      }
      if (verdict === "ok") going.push(mail);
      else if (verdict === "cap") capped++;
      else shared++;
    }
    const of = mails.length;
    if (unread > 0)
      console.error(
        `${MAIL_ALERT_PREFIX} ${notSentOf(unread, of)}: the day's count can't be read (${kind})`
      );
    if (capped > 0)
      console.error(
        `${MAIL_ALERT_PREFIX} ${notSentOf(capped, of)}: the day's cap is reached (${kind})`
      );
    if (shared > 0)
      console.error(
        `${MAIL_SHARE_PREFIX} ${notSentOf(shared, of)}: an address's share of the day is used up (${kind})`
      );
    return going;
  }
  /** The mails of `kind` among `mails` that may go (see above). */
  const allowedOf = async (kind: MailKind, mails: readonly Mail[]) =>
    isSecurityMailKind(kind)
      ? roomEach(kind, mails)
      : mails.slice(0, await room(kind, mails.length));
  return {
    async send(mail) {
      const kind = kindOf(mail);
      if ((await allowedOf(kind, [mail])).length < 1) return false;
      return lanes[laneOf(kind)].send(mail);
    },
    async sendEach(mails) {
      // Each kind in its own lane and within its own cap, in the order given.
      const byKind = new Map<MailKind, Mail[]>();
      for (const mail of mails) {
        const kind = kindOf(mail);
        byKind.set(kind, [...(byKind.get(kind) ?? []), mail]);
      }
      let taken = 0;
      for (const [kind, ofKind] of byKind) {
        const going = await allowedOf(kind, ofKind);
        if (going.length > 0)
          taken += await lanes[laneOf(kind)].sendEach(going);
      }
      return taken;
    },
  };
}

/** A text as it stands inside HTML, in an element or a quoted attribute. */
function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The mails' page: Bench's light ground and dark ink (phase 1's look). */
const PAGE_STYLE =
  "margin:0;background:#F3F8F7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#002B2F";
/** The white card a mail's content sits in. */
const CARD_STYLE =
  "background:#ffffff;border:1px solid rgba(0,43,47,0.1);border-radius:16px;padding:28px";
/** The small line under the card. */
const FOOTER_STYLE =
  "margin:16px 0 0;font-size:12px;color:rgba(0,43,47,0.45);text-align:center";

/** The six-digit code that confirms an email address. It says it expires in 10 minutes. */
export function confirmationCodeMail(input: {
  to: string;
  code: string;
}): Mail {
  const { to, code } = input;
  const subject = `Your Bench code: ${code}`;
  const text = [
    `Your Bench confirmation code is ${code}.`,
    "",
    "Enter it on Bench to confirm your email address. It expires in 10 minutes.",
    "",
    "If you didn't ask for this code, you can ignore this email.",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE};text-align:center">
        <p style="margin:0 0 6px;font-size:13px;color:rgba(0,43,47,0.55)">Confirm your email</p>
        <h1 style="margin:0 0 20px;font-size:22px;font-weight:500;letter-spacing:-0.02em">Your Bench code</h1>
        <p style="margin:0 0 20px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;font-weight:600;letter-spacing:8px">${escapeHtml(code)}</p>
        <p style="margin:0;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">Enter it on Bench to confirm your email address. It expires in 10 minutes.</p>
      </div>
      <p style="${FOOTER_STYLE}">If you didn&#39;t ask for this code, you can ignore this email.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html, kind: "code" };
}

/** Tells a member that an invitation is waiting, without saying from whom: they sign in to see. */
export function invitationMail(input: { to: string; appUrl: string }): Mail {
  const { to, appUrl } = input;
  const subject = "You have a new invitation on Bench";
  const text = [
    "Someone on Bench wants to connect with you.",
    "",
    `Sign in to see who it is and respond: ${appUrl}`,
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">Sign in to see who wants to connect with you.</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">Someone wants to connect with you</h1>
        <p style="margin:0 0 24px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          You have a new invitation waiting on Bench. Sign in to see who it is and respond.
        </p>
        <a href="${escapeHtml(appUrl)}" style="display:inline-block;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">See invitation</a>
      </div>
      <p style="${FOOTER_STYLE}">You get this email because you are a member of Bench.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html, kind: "invitation" };
}

/**
 * Tells a connection of an owner that the owner is closing their trusted
 * sale soon (docs/creator-withdrawal-model.md, Closing the trusted sale,
 * rule 7), without saying who (decided 2026-11-27): they sign in to see,
 * where the owner's picture has a green circle in their Connections for 3
 * days. Like the invitation's, it names nobody, no handle and no token, and
 * links to Bench's own address alone: the same mail for every connection.
 */
export function closingSoonMail(input: { to: string; appUrl: string }): Mail {
  const mail = noticeMail({
    to: input.to,
    subject: "A connection is closing their Trusted Sale soon",
    preview: "Sign in to Bench to see who.",
    heading: "A Trusted Sale is closing soon",
    paragraphs: [
      "A connection of yours on Bench is closing their Trusted Sale soon.",
      "Sign in to see who: for the next 3 days, their picture has a green circle in your Connections.",
    ],
    button: { label: "Open Connections", href: input.appUrl },
    footer: "You get this email because you are connected with them on Bench.",
  });
  return { ...mail, kind: "closing_soon" };
}

/** Bench's Settings page, under Bench's address: where both notices below lead. */
function settingsUrl(appUrl: string): string {
  return `${appUrl.endsWith("/") ? appUrl.slice(0, -1) : appUrl}/settings`;
}

/** Bench's page that changes an address back, under Bench's address, with the undo link's token. */
export function emailUndoUrl(appUrl: string, token: string): string {
  return `${appUrl.endsWith("/") ? appUrl.slice(0, -1) : appUrl}/email/undo#${token}`;
}

/**
 * Tells the address a member's account had until now that the account's
 * email address was changed, and what to do if that wasn't them: change it
 * back with the link, for 7 days (the verification round's R-H-08-V1;
 * account-settings.ts: undoEmailChange), or look at Settings. Whoever changed
 * it may also ask for a new passkey: the mail says the new address gets no
 * code for that for 7 days while the member has their passkey, that a new
 * passkey works only 7 days after it was asked for, and that their passkey
 * stops it. It names neither the new address nor the member. `undo` is null
 * where no link goes with it: one sent for an earlier change still holds, or
 * Bench never proved this address (the undo would make it proven; the
 * follow-up round's F-R-H-08-V1), and then the mail leads to Settings.
 */
export function emailChangedMail(input: {
  to: string;
  appUrl: string;
  undo: { url: string; until: Date } | null;
}): Mail {
  const { to, undo } = input;
  const link = settingsUrl(input.appUrl);
  const warning =
    "Whoever changed it may also ask for a new passkey for your account. The new address gets no code for that for 7 days while you have your passkey, a new passkey works only 7 days after it was asked for, and your passkey stops it: on the Settings page, or on Bench's stop page when you are signed out.";
  const notYou = undo
    ? `If that wasn't you, change it back until ${mailTime(undo.until)}. That signs every device out of Bench`
    : "If that wasn't you, sign in to Bench and look at your settings";
  const preview = undo ? "If that wasn't you, change it back." : `${notYou}.`;
  const subject = "The email address of your Bench account was changed";
  const text = [
    "The email address of your Bench account was changed. This is the address it had before.",
    "",
    `${notYou}: ${undo ? undo.url : link}`,
    "",
    warning,
    "",
    "If you changed it yourself, there is nothing you need to do.",
  ].join("\n");
  const button = undo
    ? { label: "Change it back", href: undo.url }
    : { label: "Open Settings", href: link };
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preview)}</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">Your email address was changed</h1>
        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          The email address of your Bench account was changed. This is the address it had before.
        </p>
        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          ${escapeHtml(notYou)}.
        </p>
        <p style="margin:0 0 24px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          ${escapeHtml(warning)}
        </p>
        <a href="${escapeHtml(button.href)}" style="display:inline-block;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">${button.label}</a>
      </div>
      <p style="${FOOTER_STYLE}">If you changed it yourself, there is nothing you need to do.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html };
}

/**
 * Tells the address a change put on an account that the account's address
 * was changed back, with the link mailed to the address before it
 * (account-settings.ts: undoEmailChange), and that every device was signed
 * out. If the member made the change because the old mailbox isn't theirs
 * any more, this is how they learn it. Names neither address.
 */
export function emailChangedBackMail(input: {
  to: string;
  appUrl: string;
}): Mail {
  return noticeMail({
    to: input.to,
    subject: "The email address of your Bench account was changed back",
    preview: "With the link sent to the address it had before.",
    heading: "Your email address was changed back",
    paragraphs: [
      "The email address of your Bench account was changed back to the one it had before, with the link Bench sent there, and every device was signed out of Bench. This address gets no more mail from Bench about your account.",
      "If that wasn't you, someone may read your old mailbox: sign in to Bench and change your address again, with your passkey.",
    ],
    button: { label: "Open Settings", href: settingsUrl(input.appUrl) },
    footer: "If you changed it back yourself, there is nothing you need to do.",
  });
}

/**
 * Tells a member that a replacement of the passkey that approves their
 * pulls was started (docs/connections-and-approvals.md, Wallet authority,
 * item 4): that it takes effect 7 days after it started, that until then
 * the passkey that approves pulls now keeps working, and that if they
 * didn't start it, they stop it by signing in to Bench and using that
 * passkey on the Settings page, where the mail leads. It names nobody, and
 * holds no key and no wallet.
 */
export function passkeyReplacementMail(input: {
  to: string;
  appUrl: string;
}): Mail {
  const { to } = input;
  const link = settingsUrl(input.appUrl);
  const subject = "A replacement of your Bench passkey for pulls was started";
  const text = [
    "A replacement of the passkey that approves your pulls was started on Bench. It takes effect 7 days after it was started. Until then, the passkey that approves your pulls now keeps working.",
    "",
    `If you didn't start it, sign in to Bench and stop it on the Settings page with that passkey: ${link}`,
    "",
    "If you started the replacement yourself, there is nothing you need to do.",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">It takes effect 7 days after it was started. If you didn&#39;t start it, sign in to Bench and stop it with the passkey that approves your pulls.</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">A replacement of your passkey for pulls was started</h1>
        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          A replacement of the passkey that approves your pulls was started on Bench. It takes effect 7 days after it was started. Until then, the passkey that approves your pulls now keeps working.
        </p>
        <p style="margin:0 0 24px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          If you didn&#39;t start it, sign in to Bench and stop it on the Settings page with that passkey.
        </p>
        <a href="${escapeHtml(link)}" style="display:inline-block;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">Open Settings</a>
      </div>
      <p style="${FOOTER_STYLE}">If you started the replacement yourself, there is nothing you need to do.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html, kind: "replacement" };
}

// ---------------------------------------------------------------- sign-in passkeys

/** Bench's signed-out page that stops a waiting replacement, under Bench's address. */
function stopPageUrl(appUrl: string): string {
  return `${appUrl.endsWith("/") ? appUrl.slice(0, -1) : appUrl}/passkey/stop`;
}

/** A moment as the mails write it: in UTC, with the date and the time. */
export function mailTime(at: Date): string {
  return `${at.toLocaleString("en-US", {
    timeZone: "UTC",
    month: "long",
    day: "numeric",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })} UTC`;
}

/** A plain notice: a heading, its paragraphs, a button and a footer line. */
function noticeMail(input: {
  to: string;
  subject: string;
  preview: string;
  heading: string;
  paragraphs: string[];
  button: { label: string; href: string } | null;
  footer: string;
}): Mail {
  const text = [
    ...input.paragraphs.flatMap((paragraph) => [paragraph, ""]),
    ...(input.button
      ? [`${input.button.label}: ${input.button.href}`, ""]
      : []),
    input.footer,
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(input.preview)}</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">${escapeHtml(input.heading)}</h1>
${input.paragraphs
  .map(
    (paragraph, index) =>
      `        <p style="margin:0 0 ${index === input.paragraphs.length - 1 && !input.button ? 0 : 12}px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">${escapeHtml(paragraph)}</p>`
  )
  .join("\n")}${
    input.button
      ? `
        <a href="${escapeHtml(input.button.href)}" style="display:inline-block;margin-top:12px;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">${escapeHtml(input.button.label)}</a>`
      : ""
  }
      </div>
      <p style="${FOOTER_STYLE}">${escapeHtml(input.footer)}</p>
    </div>
  </body>
</html>`;
  return { to: input.to, subject: input.subject, text, html };
}

/** The sentence every passkey mail ends its warning with: what the stop page never asks. */
const NEVER_ASKS =
  "Bench never asks for your X login or a code on that page, and never in a mail.";

/**
 * The eight-digit code that lets a member make a new passkey, for a lost
 * one or a new device (the sign-up's and Settings' codes have six). Unlike
 * the sign-up's code, the code isn't in the subject: an inbox that shows
 * subjects on a locked screen shows nothing. It says what the code does,
 * that it expires in 10 minutes, and that a new passkey made with it works
 * only 7 days later and then replaces the old one.
 */
export function recoveryCodeMail(input: { to: string; code: string }): Mail {
  const { to, code } = input;
  const subject = "Your Bench code to replace your passkey";
  const text = [
    `Your code is ${code}.`,
    "",
    "Enter it on Bench to make a new passkey, for a lost one or a new device. It expires in 10 minutes. A new passkey made with it works only 7 days later and then replaces your passkey, which keeps working until then.",
    "",
    "If you didn't ask for this code, someone who holds your X account may be trying to replace your passkey. Don't give the code to anyone.",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE};text-align:center">
        <p style="margin:0 0 6px;font-size:13px;color:rgba(0,43,47,0.55)">Replace your passkey</p>
        <h1 style="margin:0 0 20px;font-size:22px;font-weight:500;letter-spacing:-0.02em">Your Bench code</h1>
        <p style="margin:0 0 20px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;font-weight:600;letter-spacing:8px">${escapeHtml(code)}</p>
        <p style="margin:0;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">Enter it on Bench to make a new passkey, for a lost one or a new device. It expires in 10 minutes. A new passkey made with it works only 7 days later and then replaces your passkey, which keeps working until then.</p>
      </div>
      <p style="${FOOTER_STYLE}">If you didn&#39;t ask for this code, someone who holds your X account may be trying to replace your passkey. Don&#39;t give the code to anyone.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html, kind: "recovery_code" };
}

/**
 * Tells a member that a new passkey was asked for, for a lost one or a new
 * device: when it starts to work and replaces theirs, and that their
 * passkey stops it on the stop page. Sent each time one is asked for: only
 * once it went out does the new passkey wait (passkey-flows.ts:
 * finishRecovery). Names nobody and holds no key.
 */
export function passkeyRequestedMail(input: {
  to: string;
  appUrl: string;
  activatesAt: Date;
}): Mail {
  const when = mailTime(input.activatesAt);
  return noticeMail({
    to: input.to,
    subject: "A new passkey was requested for your Bench account",
    preview: `It works from ${when} unless you stop it.`,
    heading: "A new passkey was requested",
    paragraphs: [
      `Someone signed in to Bench with your X account, confirmed a code sent to this address and made a new passkey. It works from ${when} and then replaces your passkey. Until then, your passkey keeps working.`,
      `If that wasn't you, stop it now with your passkey. ${NEVER_ASKS}`,
    ],
    button: { label: "Stop it", href: stopPageUrl(input.appUrl) },
    footer: "If you asked for it yourself, there is nothing you need to do.",
  });
}

/** Tells a member that the waiting new passkey was stopped and won't work. */
export function passkeyStoppedMail(input: {
  to: string;
  requestedAt: Date;
}): Mail {
  return noticeMail({
    to: input.to,
    subject: "The new passkey for your Bench account was stopped",
    preview: "It won't work. Your passkey stays as it is.",
    heading: "The new passkey was stopped",
    paragraphs: [
      `The new passkey requested on ${mailTime(input.requestedAt)} was stopped with your passkey. It won't work, and your passkey stays as it is.`,
    ],
    button: null,
    footer:
      "If you didn't stop it, sign in to Bench and look at your passkey in Settings.",
  });
}

/**
 * Tells a member that their passkey was set up: the first one, made with X
 * at sign-in (a member who never had one, phase 1's members included). From
 * then on each new sign-in asks for it, and a new one comes only as a
 * replacement. If it wasn't them, whoever holds their X account made it.
 */
export function passkeySetUpMail(input: { to: string; appUrl: string }): Mail {
  return noticeMail({
    to: input.to,
    subject: "A passkey was set up for your Bench account",
    preview: "Each new sign-in on Bench now asks for your passkey.",
    heading: "Your passkey is set up",
    paragraphs: [
      "A passkey was set up for your Bench account. From now on, each new sign-in on Bench asks for X and your passkey.",
      "If that wasn't you, someone holds your X account: secure it, then sign in to Bench and look at your passkey in Settings.",
    ],
    button: { label: "Open Settings", href: settingsUrl(input.appUrl) },
    footer: "If it was you, there is nothing you need to do.",
  });
}
