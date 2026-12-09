import "server-only";
import { serverEnv, type ServerEnv } from "./env";
import { createMailCaps } from "./mail-caps";
import {
  createLaneMailer,
  createMailer,
  type BulkMailer,
  type Mail,
  type MailCounter,
} from "./mailer";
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
 *
 * **Bench's mails go through two Resend keys** (the verification round's
 * N-06; mail-kinds.ts): security mail through RESEND_SECURITY_API_KEY,
 * from SECURITY_MAIL_FROM, everything else through RESEND_API_KEY, from
 * MAIL_FROM; each kind within its daily cap, and each security mail within
 * its address's share of that cap, counted in the database for every
 * server together (mail-caps.ts; the follow-up round's 05-2). Production
 * needs both keys, and two different ones (env.ts). Outside production a
 * missing security key is RESEND_API_KEY's, so a dev machine with one key
 * sends its codes as before, and dev mocks count no caps: tests and dev
 * machines have no day to keep.
 */

/** A mailer for `settings`: the server's own, or a test's. `caps`: the daily caps' counter; none by default. */
export async function createServerMailer(
  settings: Pick<ServerEnv, "RESEND_API_KEY" | "MAIL_FROM" | "DEV_MOCKS"> &
    Partial<Pick<ServerEnv, "RESEND_SECURITY_API_KEY" | "SECURITY_MAIL_FROM">>,
  options: { caps?: MailCounter | null } = {}
): Promise<BulkMailer> {
  const notices = {
    apiKey: settings.RESEND_API_KEY,
    from: settings.MAIL_FROM,
  };
  const security = {
    apiKey:
      settings.RESEND_SECURITY_API_KEY ||
      (process.env.NODE_ENV !== "production" ? settings.RESEND_API_KEY : ""),
    from: settings.SECURITY_MAIL_FROM || settings.MAIL_FROM,
  };
  let outbox: { add(mail: Mail): void } | null = null;
  if (process.env.NODE_ENV !== "production" && settings.DEV_MOCKS) {
    // With a key the mails go to Resend all the same: the outbox is for none.
    outbox = (await import("./mail-outbox.dev")).devMailOutbox;
  }
  return createLaneMailer({
    lanes: {
      security: createMailer({ ...security, outbox }),
      notices: createMailer({ ...notices, outbox }),
    },
    caps: options.caps ?? null,
  });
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
    const { fakeXDirectory, FAKE_SEARCH_WAIT_MS } =
      await import("./x-directory.dev");
    // Its searches wait as long as the real one answers on average.
    return fakeXDirectory(undefined, FAKE_SEARCH_WAIT_MS);
  }
  return createXDirectory({ apiKey: settings.TWITTERAPI_IO_KEY });
}

let mailer: Promise<BulkMailer> | undefined;
let xDirectory: Promise<XDirectory> | undefined;

/**
 * This server's mailer: Resend with the settings' two keys and senders,
 * each kind within its daily cap and each security mail within its
 * address's share (mail-kinds.ts: MAIL_ADDRESS_SHARES); in a dev build
 * without a key, the dev outbox. Made once.
 */
export function serverMailer(): Promise<BulkMailer> {
  mailer ??= createServerMailer(serverEnv, {
    caps: serverEnv.DEV_MOCKS
      ? null
      : createMailCaps(serverEnv.MAIL_DAILY_CAPS),
  });
  return mailer;
}

/** This server's X directory: twitterapi.io with the settings' key; in a dev build with the fake X login (TURNKEY_FAKE), the fake accounts. Made once. */
export function serverXDirectory(): Promise<XDirectory> {
  xDirectory ??= createServerXDirectory(serverEnv);
  return xDirectory;
}
