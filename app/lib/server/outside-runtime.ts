import "server-only";
import { serverEnv, type ServerEnv } from "./env";
import { createMailer, type BulkMailer } from "./mailer";
import { createXDirectory, type XDirectory } from "./x-directory";

/**
 * The two outside services of signing up and the Connections page, from
 * the server's settings: Resend for Bench's mails (mailer.ts) and
 * twitterapi.io for finding an X account by its handle (x-directory.ts).
 * Their keys (RESEND_API_KEY, TWITTERAPI_IO_KEY) are secrets: they go into
 * the two modules' requests and nowhere else.
 *
 * A dev build stands in for both where it has to: without Resend's key its
 * mails stay in the dev outbox (mail-outbox.dev.ts), and with the fake X
 * login (TURNKEY_FAKE=1) the accounts are the fake login's
 * (x-directory.dev.ts), since X's real ones never sign in there. Production
 * builds replace NODE_ENV with "production" and drop both imports, as
 * turnkey-server.ts does (scripts/check-production-build.mjs checks).
 *
 * Each is made once per process, on first use: the directory keeps its
 * searches' answers, so there must be one.
 */

/** A mailer for `settings`: the server's own, or a test's. */
export async function createServerMailer(
  settings: Pick<ServerEnv, "RESEND_API_KEY" | "MAIL_FROM" | "DEV_MOCKS">
): Promise<BulkMailer> {
  const resend = {
    apiKey: settings.RESEND_API_KEY,
    from: settings.MAIL_FROM,
  };
  if (process.env.NODE_ENV !== "production" && settings.DEV_MOCKS) {
    const { devMailOutbox } = await import("./mail-outbox.dev");
    // With a key the mails go to Resend all the same: the outbox is for none.
    return createMailer({ ...resend, outbox: devMailOutbox });
  }
  return createMailer({ ...resend, outbox: null });
}

/** An X directory for `settings`: the server's own, or a test's. */
export async function createServerXDirectory(
  settings: Pick<ServerEnv, "TWITTERAPI_IO_KEY" | "DEV_MOCKS" | "TURNKEY_FAKE">
): Promise<XDirectory> {
  if (
    process.env.NODE_ENV !== "production" &&
    settings.DEV_MOCKS &&
    settings.TURNKEY_FAKE
  ) {
    // Whatever key there is: X's real accounts never sign in with the fake login.
    const { fakeXDirectory } = await import("./x-directory.dev");
    return fakeXDirectory();
  }
  return createXDirectory({ apiKey: settings.TWITTERAPI_IO_KEY });
}

let mailer: Promise<BulkMailer> | undefined;
let xDirectory: Promise<XDirectory> | undefined;

/** This server's mailer: Resend with the settings' key and sender; in a dev build without a key, the dev outbox. Made once. */
export function serverMailer(): Promise<BulkMailer> {
  mailer ??= createServerMailer(serverEnv);
  return mailer;
}

/** This server's X directory: twitterapi.io with the settings' key; in a dev build with the fake X login (TURNKEY_FAKE), the fake accounts. Made once. */
export function serverXDirectory(): Promise<XDirectory> {
  xDirectory ??= createServerXDirectory(serverEnv);
  return xDirectory;
}
