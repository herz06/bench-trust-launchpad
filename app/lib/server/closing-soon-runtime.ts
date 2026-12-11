import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import { TERMS_VERSION } from "../onboarding/terms";
import { asOneReader, sharedPacedSender } from "./chain-history";
import {
  closingSoonRecipients,
  closingSoonUntil,
  pressClosingSoon,
} from "./closing-soon";
import type {
  ClosingSoonAction,
  ClosingSoonHandlerDependencies,
  OwnSaleState,
} from "./closing-soon-handlers";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import {
  effectivePhase,
  readLaunchSettings,
  readTokenState,
} from "./launch-chain";
import { closingSoonMail, MAIL_ALERT_PREFIX, type BulkMailer } from "./mailer";
import { isNetworkMember } from "./network";
import { hasAcceptedTerms } from "./onboarding";
import { serverMailer } from "./outside-runtime";
import { createRateLimiter } from "./rate-limit";
import { createSaleRpc } from "./sale-book";
import { isSameOrigin } from "./same-origin";
import { getSessionUser } from "./session";
import type { AccountReader } from "./token-chain";
import { memberWallet } from "./wallets";

/**
 * The "closing soon" routes' dependencies for this server
 * (closing-soon-handlers.ts has the rules): the member from their session,
 * their own wallet from their row (wallets.ts), their token's state and
 * Bench's launch switch from the chain, the signal and its recipients from
 * Bench's database (closing-soon.ts), and Resend for the mails (mailer.ts).
 *
 * - **Who asks** is the session's member, set up once they have finished
 *   signing up and accepted the terms as they stand now, as for publishing
 *   (profile-runtime.ts). Of their row only the id, the X account id and
 *   that go any further from here.
 * - **The chain is read through the server's one paced line to the RPC,**
 *   as one reader of its own, as My Token's holders route reads
 *   (my-token-runtime.ts): the owner's token state, then the global
 *   settings. A close counts as open again from 7 days on, as the program
 *   treats it (launch-chain.ts: effectivePhase).
 * - **The mails go out once the answer is out** (`after`, Next's, from the
 *   route), all through Resend's batch endpoint (mailer.ts: sendEach); a
 *   dev build without Resend's key keeps them in its outbox. What didn't
 *   go out is logged as counts, never an address.
 * - **Limits per member,** per server instance, like every limit here: a
 *   page reads its signal now and then; a press is rare, and the 3 days of
 *   the database's rule limit what one can start whatever the server.
 */

/** Reads of the owner's own signal: 60 per member per minute. My Token reads it when it opens. */
export const CLOSING_SOON_READ_LIMIT = { limit: 60, windowMs: 60_000 };
/** Presses: 10 per member per 10 minutes. One starts a signal; the rest is room for a retry. */
export const CLOSING_SOON_PRESS_LIMIT = { limit: 10, windowMs: 10 * 60_000 };

const limiters: Record<ClosingSoonAction, (memberId: string) => boolean> = {
  read: createRateLimiter(
    CLOSING_SOON_READ_LIMIT.limit,
    CLOSING_SOON_READ_LIMIT.windowMs
  ),
  announce: createRateLimiter(
    CLOSING_SOON_PRESS_LIMIT.limit,
    CLOSING_SOON_PRESS_LIMIT.windowMs
  ),
};

/** Where the sale of `wallet`'s token stands, from what `getAccount` reads (see above). */
export async function saleStateOf(
  reader: Pick<AccountReader, "getAccount">,
  wallet: Address,
  nowSeconds: bigint
): Promise<OwnSaleState> {
  const state = await readTokenState(reader, wallet);
  if (!state) return { kind: "none" };
  const phase = effectivePhase(state, nowSeconds);
  if (phase === SalePhase.Live) return { kind: "live" };
  if (phase === SalePhase.Closed) return { kind: "closed" };
  const settings = await readLaunchSettings(reader);
  return { kind: "open", launchesOpen: settings?.launchesOpen === true };
}

/** This server's reader of the chain for the presses: made on first use. */
let reading: Pick<AccountReader, "getAccount"> | undefined;

function serverReader(): Pick<AccountReader, "getAccount"> {
  if (!reading) {
    const rpcUrl = serverEnv.SOLANA_RPC_URL;
    const sale = createSaleRpc(rpcUrl, asOneReader(sharedPacedSender(rpcUrl)));
    reading = {
      // One account at a time, through the same line as the rest of this reading.
      getAccount: async (at) => (await sale.accounts([at]))[0] ?? null,
    };
  }
  return reading;
}

/**
 * The mails of a press: one to each address, the same mail for all
 * (mailer.ts: closingSoonMail), once the answer is out. Never throws: on a
 * host that can't keep work alive after an answer, `after` throws, and the
 * mails start at once and go as far as the host lets them, as the close's
 * follow-up does (close-sale-runtime.ts), so a press that is stored is
 * never answered as failed.
 *
 * The sale is read again right before the mails go (`stillOpen`; the
 * verification round's N-27): a sale that isn't open any more (closed,
 * launched, or called open by a node behind the owner's close) mails
 * nobody, and neither does one that can't be read again. Either is a line
 * with counts only, the second with the mail alert's prefix.
 */
export function createClosingSoonMail(parts: {
  after(task: () => Promise<void>): void;
  mailer(): Promise<BulkMailer>;
  /** Where the mail's button leads: Bench's own address. */
  appUrl: string;
}): (addresses: readonly string[], stillOpen: () => Promise<boolean>) => void {
  return (addresses, stillOpen) => {
    const task = async () => {
      let open: boolean;
      try {
        open = await stillOpen();
      } catch {
        console.error(
          `${MAIL_ALERT_PREFIX} [closing-soon] ${addresses.length} mails held: the sale couldn't be read again`
        );
        return;
      }
      if (!open) {
        console.error(
          `[closing-soon] the sale isn't open any more: ${addresses.length} mails not sent`
        );
        return;
      }
      try {
        const mailer = await parts.mailer();
        // `sendEach` never throws and logs its own failures, without an address.
        const taken = await mailer.sendEach(
          addresses.map((to) => closingSoonMail({ to, appUrl: parts.appUrl }))
        );
        if (taken < addresses.length)
          console.error(
            `${MAIL_ALERT_PREFIX} [closing-soon] ${addresses.length - taken} of ${addresses.length} mails not sent`
          );
      } catch {
        console.error(`${MAIL_ALERT_PREFIX} [closing-soon] mails: no mailer`);
      }
    };
    try {
      parts.after(task);
    } catch {
      console.error("[closing-soon] mails can't be kept alive");
      void task();
    }
  };
}

/**
 * The two routes' dependencies for this server (see above). `after` is
 * Next's, from the route: it keeps the server at the mails once the answer
 * is out. A test passes its own database, session and chain, and so runs
 * these very dependencies.
 */
export function closingSoonDependencies(
  after: (task: () => Promise<void>) => void,
  on: {
    database?: Database;
    sessionUser?: () => Promise<{
      id: string;
      xUserId: string;
      onboardedAt: Date | null;
    } | null>;
    saleOf?: ClosingSoonHandlerDependencies["saleOf"];
    mailer?: () => Promise<BulkMailer>;
    now?: () => number;
    /** Whether closing is paused for everyone. Default: the server's CLOSES_PAUSED. */
    closesPaused?: () => boolean;
  } = {}
): ClosingSoonHandlerDependencies {
  const database = on.database ?? db;
  const sessionUser = on.sessionUser ?? getSessionUser;
  const now = on.now ?? Date.now;
  return {
    sameOrigin: isSameOrigin,
    member: async () => {
      const user = await sessionUser();
      if (!user) return null;
      return {
        id: user.id,
        xUserId: user.xUserId,
        setUp:
          user.onboardedAt !== null &&
          (await hasAcceptedTerms(user.id, TERMS_VERSION, database)),
      };
    },
    isNetworkMember: (member) => isNetworkMember(member, database),
    allow: (memberId, what) => limiters[what](memberId),
    memberWallet: (memberId) => memberWallet(memberId, database),
    saleOf:
      on.saleOf ??
      ((wallet) =>
        saleStateOf(serverReader(), wallet, BigInt(Math.floor(now() / 1000)))),
    press: (memberId, at) => pressClosingSoon(memberId, at, database),
    until: (memberId, at) => closingSoonUntil(memberId, at, database),
    recipients: (memberId) => closingSoonRecipients(memberId, database),
    mail: createClosingSoonMail({
      after,
      mailer: on.mailer ?? serverMailer,
      appUrl: serverEnv.APP_ORIGIN,
    }),
    now,
    closesPaused: on.closesPaused ?? (() => serverEnv.CLOSES_PAUSED),
  };
}
