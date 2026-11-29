import "server-only";
import { serverEnv } from "./env";
import type { Mail } from "./mailer";

/**
 * The dev outbox: where a dev build without Resend's key keeps the mails it
 * would have sent (this file is `*.dev.ts`), so that signing up can be tried
 * without a mail account. `GET /api/dev/mail` shows them, newest first: the
 * confirmation code is read there instead of from an inbox.
 *
 * In memory, in one process, and only the newest 50: a restart empties it.
 * It holds addresses and codes, so it exists only with BENCH_DEV_MOCKS=1
 * outside production, and scripts/check-production-build.mjs fails a
 * production build that contains it.
 */

/**
 * The name the mails are kept under on `globalThis`: one outbox across hot
 * reloads, and however often the dev server loads this module (as db.ts
 * keeps its one pool), so the route shows what the mailer put in. It's also
 * the marker that scripts/check-production-build.mjs looks for: a production
 * build must never contain it.
 */
export const DEV_MAIL_OUTBOX_KEY = "bench-dev-mail-outbox-v1";

/** How many mails are kept: the newest. */
export const DEV_MAIL_OUTBOX_SIZE = 50;

const globalOutbox = globalThis as typeof globalThis & {
  [DEV_MAIL_OUTBOX_KEY]?: Mail[];
};

/** The mails kept, newest first. */
function kept(): Mail[] {
  if (process.env.NODE_ENV === "production" || !serverEnv.DEV_MOCKS) {
    throw new Error(
      `The dev mail outbox (${DEV_MAIL_OUTBOX_KEY}) needs BENCH_DEV_MOCKS=1 outside production`
    );
  }
  return (globalOutbox[DEV_MAIL_OUTBOX_KEY] ??= []);
}

/** A mail and nothing else: whatever more the object passed as one holds stays out. Its kind, where it has one, is kept (mail-kinds.ts). */
const copyOf = ({ to, subject, text, html, kind }: Mail): Mail => ({
  to,
  subject,
  text,
  html,
  ...(kind ? { kind } : {}),
});

export const devMailOutbox: { add(mail: Mail): void; newest(): Mail[] } = {
  /** Keeps `mail` as the newest, and drops the oldest beyond 50. */
  add(mail) {
    const mails = kept();
    mails.unshift(copyOf(mail));
    if (mails.length > DEV_MAIL_OUTBOX_SIZE)
      mails.length = DEV_MAIL_OUTBOX_SIZE;
  },
  /** The mails kept, newest first, as copies: changing them changes nothing here. */
  newest() {
    return kept().map(copyOf);
  },
};
