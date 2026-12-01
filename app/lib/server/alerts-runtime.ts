import "server-only";
import {
  createAlertSender,
  installConsoleAlerts,
  type AlertSender,
} from "./alerts";
import type { ServerEnv } from "./env";
import { createMailer, type Mail } from "./mailer";

/**
 * A process's alert sender from the server's settings (alerts.ts): to the
 * addresses in ALERT_EMAILS, through the security mail's Resend key and
 * sender, as outside-runtime.ts picks them (outside production a missing
 * security key is RESEND_API_KEY's). Null without ALERT_EMAILS: nothing is
 * mailed then, and nothing is tapped or gathered.
 *
 * A dev build without a key keeps the mails in the dev outbox
 * (mail-outbox.dev.ts), and says each one's subject on a plain line, since
 * a job's process has no page that shows its outbox. Production builds
 * replace NODE_ENV and drop that import (scripts/check-production-build.mjs).
 */
export async function createServerAlertSender(
  settings: Pick<
    ServerEnv,
    | "ALERT_EMAILS"
    | "RESEND_API_KEY"
    | "RESEND_SECURITY_API_KEY"
    | "SECURITY_MAIL_FROM"
    | "MAIL_FROM"
    | "DEV_MOCKS"
    | "SOLANA_CLUSTER"
  >,
  /** Which process this is: the web server, or the jobs' runner. */
  from: "web" | "jobs"
): Promise<AlertSender | null> {
  if (settings.ALERT_EMAILS.length === 0) return null;
  let outbox: { add(mail: Mail): void } | null = null;
  if (process.env.NODE_ENV !== "production" && settings.DEV_MOCKS) {
    const { devMailOutbox } = await import("./mail-outbox.dev");
    outbox = {
      add(mail) {
        devMailOutbox.add(mail);
        console.info(`[alerts] kept in the dev outbox: ${mail.subject}`);
      },
    };
  }
  return createAlertSender({
    mailer: createMailer({
      apiKey:
        settings.RESEND_SECURITY_API_KEY ||
        (process.env.NODE_ENV !== "production" ? settings.RESEND_API_KEY : ""),
      from: settings.SECURITY_MAIL_FROM || settings.MAIL_FROM,
      outbox,
    }),
    to: settings.ALERT_EMAILS,
    source: `${from}, ${settings.SOLANA_CLUSTER}`,
  });
}

type ServerAlertSettings = Parameters<typeof createServerAlertSender>[0];

/**
 * The web server's alerts (instrumentation.ts calls this last, once its
 * start checks have passed): from here on every line it logs with an
 * alert's marker is mailed to ALERT_EMAILS. Says in one line whether it
 * does, with how many addresses and none of them. The sender the tap hands
 * the lines to; null where nothing is tapped.
 */
export async function installServerAlerts(
  settings: ServerAlertSettings,
  target: Pick<Console, "log" | "info" | "warn" | "error"> = console
): Promise<AlertSender | null> {
  const sender = await createServerAlertSender(settings, "web");
  if (!sender) {
    target.info(
      "[alerts] ALERT_EMAILS isn't set: alerts stay in the log, and nothing is mailed"
    );
    return null;
  }
  installConsoleAlerts(sender, target);
  const count = settings.ALERT_EMAILS.length;
  target.info(
    `[alerts] lines marked as alerts are mailed to ${count} ${count === 1 ? "address" : "addresses"}`
  );
  return sender;
}
