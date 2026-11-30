import "server-only";
import { users } from "@bench-network/db";
import type { Address } from "@solana/kit";
import { and, inArray, isNotNull } from "drizzle-orm";
import { db, type Database } from "./db";
import { MAIL_ALERT_PREFIX, type BulkMailer, type Mail } from "./mailer";
import { membersForWallets } from "./wallets";

/**
 * The notice to the depositors whose orders a close revealed, once that
 * close has lapsed and the sale is open again (the verification round's
 * N-08; docs/creator-withdrawal-model.md, Closing the trusted sale, rule 5).
 *
 * - **Why.** The reveal put each order's level and secret on the chain. A
 *   lapse touches no ticket, so an order whose depositor changes nothing
 *   stays in force in the reopened sale with that same, public level, and
 *   the next close fills it with that level. Anyone can read it, and set
 *   their own orders against it, until then. A level change seals the order
 *   anew, under the new round's secret.
 * - **Who.** Every depositor whose order the lapsed close's book holds and
 *   whose ticket still holds a deposit (launcher.ts: the settle job's fill
 *   books step reads them from the book's orders before it closes the
 *   book). Those with a confirmed address are told; the others aren't.
 * - **When.** Once, when the settle job closes that close's book: the first
 *   run after the lapse, so the depositors get the day before the owner may
 *   close again (REOPEN_WAIT). The book's close is the marker that it was
 *   told: nothing is stored, and a book that is gone is never listed again.
 * - **How.** Mail, one to each address, through Resend's batch endpoint
 *   (mailer.ts: sendEach), with nothing in it of the member, the token or the
 *   level: like the closing-soon mail, it names nobody, and the member reads
 *   which sale it is on Bench's pages.
 *
 * Wallets are paired with members here, in the job's memory only, never
 * written or logged (docs/connections-and-approvals.md, Storage 6 and 7).
 */

/** The mail. It names no member, token or level. */
export function levelPublicMail(input: { to: string; appUrl: string }): Mail {
  const subject = "Your trust level in a sale on Bench is public";
  const paragraphs = [
    "A Trusted Sale you have a deposit in was closed, and didn't launch within 7 days, so it is open again.",
    "When it closed, its orders were revealed on the chain, yours included: anyone can read the trust level you set. It stays your order's level until you change it.",
    "If you want your level hidden again, change it on the sale's page before its owner closes the sale again, which they can do a day after it reopened at the earliest. You can also take your deposit back.",
  ];
  const button = { label: "Open Bench", href: input.appUrl };
  const footer =
    "You get this email because you have a deposit in that Trusted Sale.";
  const text = [
    ...paragraphs.flatMap((paragraph) => [paragraph, ""]),
    `${button.label}: ${button.href}`,
    "",
    footer,
  ].join("\n");
  const html = `<!DOCTYPE html>
<html>
  <body style="${PAGE_STYLE}">
    <!-- What an inbox shows beside the subject; hidden in the mail itself. -->
    <div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml("Change it if you want it hidden.")}</div>
    <div style="max-width:480px;margin:0 auto;padding:40px 24px">
      <div style="${CARD_STYLE}">
        <h1 style="margin:0 0 16px;font-size:22px;font-weight:500;letter-spacing:-0.02em">${escapeHtml("Your trust level is public")}</h1>
${paragraphs
  .map(
    (paragraph) =>
      `        <p style="margin:0 0 12px;font-size:14px;line-height:22px;color:rgba(0,43,47,0.65)">${escapeHtml(paragraph)}</p>`
  )
  .join("\n")}
        <a href="${escapeHtml(button.href)}" style="display:inline-block;margin-top:12px;background:#002B2F;color:#ffffff;text-decoration:none;font-size:14px;font-weight:500;padding:12px 20px;border-radius:999px">${escapeHtml(button.label)}</a>
      </div>
      <p style="${FOOTER_STYLE}">${escapeHtml(footer)}</p>
    </div>
  </body>
</html>`;
  // A notice of the sale, not of the member's account: the notices' key (N-06).
  return { to: input.to, subject, text, html, kind: "level_public" };
}

/** The page around a mail's card, as mailer.ts's notices have it. */
const PAGE_STYLE =
  "margin:0;background:#F3F8F7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#002B2F";
/** The white card a mail's content sits in. */
const CARD_STYLE =
  "background:#ffffff;border:1px solid rgba(0,43,47,0.1);border-radius:16px;padding:28px";
/** The small line under the card. */
const FOOTER_STYLE =
  "margin:16px 0 0;font-size:12px;color:rgba(0,43,47,0.45);text-align:center";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** How many members one statement asks about. */
const MEMBERS_PER_READ = 1_000;

/**
 * The confirmed addresses of the members whose wallets these are, each
 * once: a member found through their wallet's keyed hash (wallets.ts:
 * membersForWallets), with an address they confirmed with a code. A wallet
 * that is no member's, or a member without a confirmed address, adds none.
 */
export async function confirmedAddressesOf(
  wallets: readonly Address[],
  database: Database = db
): Promise<string[]> {
  const members = await membersForWallets(wallets, database);
  const ids = [...new Set([...members.values()].map((member) => member.id))];
  const addresses = new Set<string>();
  for (let i = 0; i < ids.length; i += MEMBERS_PER_READ) {
    const rows = await database
      .select({ email: users.email })
      .from(users)
      .where(
        and(
          inArray(users.id, ids.slice(i, i + MEMBERS_PER_READ)),
          isNotNull(users.email),
          isNotNull(users.emailVerifiedAt)
        )
      );
    for (const row of rows) if (row.email) addresses.add(row.email);
  }
  return [...addresses];
}

/**
 * The settle job's notice (launcher.ts: SettleDependencies.tellLevelsPublic):
 * mails each depositor of `wallets` who has a confirmed address. How many
 * mails Resend took. Never throws: a database or a mailer that fails tells
 * nobody, said in a line with counts only.
 */
export function createLevelPublicNotice(parts: {
  mailer(): Promise<BulkMailer>;
  addressesOf(wallets: readonly Address[]): Promise<string[]>;
  /** Where the mail's button leads: Bench's own address. */
  appUrl: string;
  /** Where the lines go: `console.error` by default. */
  log?(line: string): void;
}): (wallets: readonly Address[]) => Promise<number> {
  const log = parts.log ?? ((line: string) => console.error(line));
  return async (wallets) => {
    if (wallets.length === 0) return 0;
    let addresses: string[];
    try {
      addresses = await parts.addressesOf(wallets);
    } catch {
      // The database's own error may carry what was asked: never logged.
      log(
        `${MAIL_ALERT_PREFIX} [settle-sales] level-public notices: the addresses can't be read`
      );
      return 0;
    }
    if (addresses.length === 0) return 0;
    try {
      const mailer = await parts.mailer();
      // `sendEach` never throws and logs its own failures, without an address.
      const taken = await mailer.sendEach(
        addresses.map((to) => levelPublicMail({ to, appUrl: parts.appUrl }))
      );
      if (taken < addresses.length)
        log(
          `${MAIL_ALERT_PREFIX} [settle-sales] level-public notices: ${addresses.length - taken} of ${addresses.length} mails not sent`
        );
      return taken;
    } catch {
      log(
        `${MAIL_ALERT_PREFIX} [settle-sales] level-public notices: no mailer`
      );
      return 0;
    }
  };
}
