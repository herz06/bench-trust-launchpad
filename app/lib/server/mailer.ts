import "server-only";

/**
 * Bench's mails, sent through Resend: the code that confirms an email
 * address, and the notices that an invitation is waiting, that an account's
 * email address was changed, and that a replacement of passkeys was started.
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
 *   fixed line per failure (`[mail] not sent: rejected 422`): a word of this
 *   module's and, where Resend answered, its status as a number. What Resend
 *   or the network said is dropped, since it could repeat the key, the
 *   address or the mail itself, and a mail can carry a code.
 */

/** Resend's API for sending one mail. */
export const RESEND_EMAILS_URL = "https://api.resend.com/emails";

/** How long Resend gets to take a mail. */
export const MAIL_TIMEOUT_MS = 5_000;
/** The wait after a 429 that names no usable one. */
export const MAIL_RETRY_WAIT_MS = 1_000;
/** The longest wait after a 429, whatever it asks for: someone is waiting for the answer. */
export const MAIL_RETRY_MAX_WAIT_MS = 2_000;

export type Mail = { to: string; subject: string; text: string; html: string };

export type Mailer = {
  /**
   * Sends one mail. True once Resend has taken it, or, where there is no
   * key and an outbox, once it is in the outbox. Never throws. Never logs
   * an address, a subject or a mail's text.
   */
  send(mail: Mail): Promise<boolean>;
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
  console.error(`[mail] not sent: ${failure}`);
  return false;
}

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
  /** Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}): Mailer {
  const { apiKey, from, outbox } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? MAIL_TIMEOUT_MS;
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

  return {
    async send(mail) {
      try {
        if (!apiKey) {
          if (!outbox) return notSent("not_configured");
          outbox.add(mail);
          return true;
        }
        if (!from) return notSent("not_configured");
        let response = await post(mail);
        if (statusOf(response) === 429) {
          // Too many requests in this second: once more, a little later.
          const wait = retryWaitMs(response);
          drop(response);
          await sleep(wait);
          response = await post(mail);
        }
        drop(response);
        if (!response.ok) return notSent(`rejected ${statusOf(response)}`);
        return true;
      } catch (error) {
        // No answer, or an outbox that failed. The error's text is dropped.
        return notSent(timedOut(error) ? "timeout" : "unreachable");
      }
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
  return { to, subject, text, html };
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
  return { to, subject, text, html };
}

/** Bench's Settings page, under Bench's address: where both notices below lead. */
function settingsUrl(appUrl: string): string {
  return `${appUrl.endsWith("/") ? appUrl.slice(0, -1) : appUrl}/settings`;
}

/**
 * Tells the address a member's account had until now that the account's
 * email address was changed, and what to do if that wasn't them. Whoever
 * changed it may hold their X account, and so may also start replacing
 * their passkeys: the mail warns of that, says when a replacement takes
 * effect, and that any passkey they still have stops it on the Settings
 * page, where it leads, once they are signed in. It names neither the new
 * address nor the member.
 */
export function emailChangedMail(input: { to: string; appUrl: string }): Mail {
  const { to } = input;
  const link = settingsUrl(input.appUrl);
  const subject = "The email address of your Bench account was changed";
  const text = [
    "The email address of your Bench account was changed. This is the address it had before.",
    "",
    `If that wasn't you, sign in to Bench and look at your settings: ${link}`,
    "",
    "Someone who holds your X account may also start replacing your passkeys. A replacement takes effect 7 days after it was started, and any passkey you still have stops it on the Settings page once you are signed in.",
    "",
    "If you changed it yourself, there is nothing you need to do.",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">If that wasn&#39;t you, sign in to Bench and look at your settings.</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">Your email address was changed</h1>
        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          The email address of your Bench account was changed. This is the address it had before.
        </p>
        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          If that wasn&#39;t you, sign in to Bench and look at your settings.
        </p>
        <p style="margin:0 0 24px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          Someone who holds your X account may also start replacing your passkeys. A replacement takes effect 7 days after it was started, and any passkey you still have stops it on the Settings page once you are signed in.
        </p>
        <a href="${escapeHtml(link)}" style="display:inline-block;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">Open Settings</a>
      </div>
      <p style="${FOOTER_STYLE}">If you changed it yourself, there is nothing you need to do.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html };
}

/**
 * Tells a member that a replacement of their passkeys was started
 * (docs/connections-and-approvals.md, Wallet authority, item 4): that it
 * takes effect 7 days after it started, that until then every passkey they
 * still have keeps working, and that if they didn't start it, they stop it
 * by signing in to Bench and using any passkey they still have on the
 * Settings page, where the mail leads. It names nobody, and holds no key
 * and no wallet.
 */
export function passkeyReplacementMail(input: {
  to: string;
  appUrl: string;
}): Mail {
  const { to } = input;
  const link = settingsUrl(input.appUrl);
  const subject = "A replacement of your Bench passkeys was started";
  const text = [
    "A replacement of your passkeys was started on Bench. It takes effect 7 days after it was started. Until then, every passkey you still have keeps working.",
    "",
    `If you didn't start it, sign in to Bench and stop it on the Settings page with any passkey you still have: ${link}`,
    "",
    "If you started the replacement yourself, there is nothing you need to do.",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">It takes effect 7 days after it was started. If you didn&#39;t start it, sign in to Bench and stop it with a passkey you still have.</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">A replacement of your passkeys was started</h1>
        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          A replacement of your passkeys was started on Bench. It takes effect 7 days after it was started. Until then, every passkey you still have keeps working.
        </p>
        <p style="margin:0 0 24px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">
          If you didn&#39;t start it, sign in to Bench and stop it on the Settings page with any passkey you still have.
        </p>
        <a href="${escapeHtml(link)}" style="display:inline-block;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">Open Settings</a>
      </div>
      <p style="${FOOTER_STYLE}">If you started the replacement yourself, there is nothing you need to do.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html };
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
 * The six-digit code that lets a member who lost every passkey ask for a new
 * one. Unlike the sign-up's code, the code isn't in the subject: an inbox
 * that shows subjects on a locked screen shows nothing. It says what the
 * code does, that it expires in 10 minutes, and that a new passkey made with
 * it works only 7 days later.
 */
export function recoveryCodeMail(input: { to: string; code: string }): Mail {
  const { to, code } = input;
  const subject = "Your Bench code to replace a lost passkey";
  const text = [
    `Your code is ${code}.`,
    "",
    "Enter it on Bench to make a new passkey because you lost yours. It expires in 10 minutes. A new passkey made with it works only 7 days later, and until then any passkey you still have keeps working.",
    "",
    "If you didn't ask for this code, someone who holds your X account may be trying to replace your passkey. Don't give the code to anyone.",
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE};text-align:center">
        <p style="margin:0 0 6px;font-size:13px;color:rgba(0,43,47,0.55)">Replace a lost passkey</p>
        <h1 style="margin:0 0 20px;font-size:22px;font-weight:500;letter-spacing:-0.02em">Your Bench code</h1>
        <p style="margin:0 0 20px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:34px;font-weight:600;letter-spacing:8px">${escapeHtml(code)}</p>
        <p style="margin:0;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">Enter it on Bench to make a new passkey because you lost yours. It expires in 10 minutes. A new passkey made with it works only 7 days later, and until then any passkey you still have keeps working.</p>
      </div>
      <p style="${FOOTER_STYLE}">If you didn&#39;t ask for this code, someone who holds your X account may be trying to replace your passkey. Don&#39;t give the code to anyone.</p>
    </div>
  </body>
</html>`;
  return { to, subject, text, html };
}

/**
 * Tells a member that a new passkey was asked for, because every passkey was
 * said to be lost: when it starts to work and replaces theirs, and that any
 * passkey they still have stops it on the stop page. Sent each time one is
 * asked for. Names nobody and holds no key.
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
      `Someone signed in to Bench with your X account, confirmed a code sent to this address and made a new passkey, saying every passkey was lost. It works from ${when} and then replaces your passkeys. Until then, every passkey you have keeps working.`,
      `If that wasn't you, stop it now with any passkey you still have. ${NEVER_ASKS}`,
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
    preview: "It won't work. Your passkeys stay as they are.",
    heading: "The new passkey was stopped",
    paragraphs: [
      `The new passkey requested on ${mailTime(input.requestedAt)} was stopped with one of your passkeys. It won't work, and your passkeys stay as they are.`,
    ],
    button: null,
    footer:
      "If you didn't stop it, sign in to Bench and look at your passkeys in Settings.",
  });
}

/** Tells a member that a passkey was added to their account (or their first one set up). */
export function passkeyAddedMail(input: {
  to: string;
  appUrl: string;
  first: boolean;
}): Mail {
  return noticeMail({
    to: input.to,
    subject: input.first
      ? "A passkey was set up for your Bench account"
      : "A passkey was added to your Bench account",
    preview: "Each new sign-in on Bench now asks for one of your passkeys.",
    heading: input.first ? "Your passkey is set up" : "A passkey was added",
    paragraphs: [
      input.first
        ? "A passkey was set up for your Bench account. From now on, each new sign-in on Bench asks for X and one of your passkeys."
        : "A passkey was added to your Bench account. It works at once, like your other passkeys.",
      "If that wasn't you, sign in to Bench and look at your passkeys in Settings.",
    ],
    button: { label: "Open Settings", href: settingsUrl(input.appUrl) },
    footer: "If it was you, there is nothing you need to do.",
  });
}

/** Tells a member that one of their passkeys was removed. */
export function passkeyRemovedMail(input: {
  to: string;
  appUrl: string;
}): Mail {
  return noticeMail({
    to: input.to,
    subject: "A passkey was removed from your Bench account",
    preview: "It no longer signs in.",
    heading: "A passkey was removed",
    paragraphs: [
      "One of your passkeys was removed from your Bench account and no longer signs in. Your other passkeys keep working.",
      "If that wasn't you, sign in to Bench and look at your passkeys in Settings.",
    ],
    button: { label: "Open Settings", href: settingsUrl(input.appUrl) },
    footer: "If it was you, there is nothing you need to do.",
  });
}

/** Tells a member that replacing a lost passkey is paused after too many wrong codes. */
export function recoveryPausedMail(input: { to: string }): Mail {
  return noticeMail({
    to: input.to,
    subject: "Replacing a passkey on your Bench account is paused",
    preview: "Too many wrong codes were entered.",
    heading: "Too many wrong codes",
    paragraphs: [
      "Too many wrong codes were entered to replace a lost passkey on your Bench account, so asking for a new passkey is paused for a day. Your passkeys stay as they are.",
      "If that wasn't you, someone who holds your X account may be trying to replace your passkey. Don't give a code from Bench to anyone.",
    ],
    button: null,
    footer: "If it was you, wait a day and ask for a new code.",
  });
}
