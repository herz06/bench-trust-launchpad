/**
 * The Connections page's decisions, as plain functions (the page itself is
 * app/components/site/connections-view.tsx): which tab a visit starts on,
 * what an invite field's text is, what a row says about the other's token,
 * and the words of the two pop-ups. No server-only code.
 */
import type { MarketAmount, MarketToken } from "../market/types";
import { xHandleSchema } from "../x-handle";
import type { ConnectionsLimits } from "./types";

export type ConnectionsTab = "received" | "sent" | "connected";

export const CONNECTIONS_TABS: ReadonlyArray<[ConnectionsTab, string]> = [
  ["received", "Invites received"],
  ["sent", "Invites sent"],
  ["connected", "Connections"],
];

export const CONNECTIONS_EMPTY: Record<ConnectionsTab, string> = {
  received:
    "No open invitations. When someone wants to connect with you, it shows up here.",
  sent: "No open invites. Invite someone above and it shows up here until they accept.",
  connected: "No connections yet. Accept an invitation or invite someone.",
};

/** Rows per tab at first, and how many more each "Load more" adds. */
export const CONNECTIONS_PAGE_SIZE = 10;
/** The most rows of a list Bench answers with (app/lib/server/invites.ts holds the same number; a test holds the two together). */
export const CONNECTIONS_MOST_ROWS = 1_000;

/**
 * How many more rows "Load more" can still bring: what the list holds
 * beyond the rows shown, as far as Bench answers with rows at all. 0 once
 * the most rows are shown, however many the list holds: the button must
 * not offer what no request brings.
 */
export function rowsLeftToLoad(total: number, shown: number): number {
  return Math.max(0, Math.min(total, CONNECTIONS_MOST_ROWS) - shown);
}

/** Whether a list holds more rows than a page can ever show: it then says that it shows the newest. */
export function listIsCut(total: number): boolean {
  return total > CONNECTIONS_MOST_ROWS;
}

/** The tab a visit starts on. Chosen once per visit, so invites that arrive never move someone off the tab they're reading. */
export function defaultTab(totals: ConnectionsLimits): ConnectionsTab {
  if (totals.received > 0) return "received";
  return totals.connected > 0 ? "connected" : "sent";
}

/** What was typed into the invite field as X writes a handle ("@Lena " → "lena"); null if it is none. */
export function inviteHandleOf(typed: string): string | null {
  const handle = xHandleSchema.safeParse(typed);
  return handle.success ? handle.data : null;
}

/**
 * What the invite field starts with when a link names someone to invite
 * (`/?invite=lena`, from a token's page): the handle as X writes it, or
 * nothing for anything that isn't one handle. It only fills the field:
 * nothing is sent until the member presses Invite and confirms.
 */
export function inviteFromLink(value: string | string[] | undefined): string {
  return typeof value === "string" ? (inviteHandleOf(value) ?? "") : "";
}

/**
 * Why what was typed can't be sent as an invite, said before anything is
 * asked of Bench; null if it can. Bench checks all of it again.
 */
export function inviteRefusal(typed: string, myXHandle: string): string | null {
  if (typed.trim().replace(/^@/, "") === "") return "Enter an X handle";
  const handle = inviteHandleOf(typed);
  if (handle === null)
    return "X handles use 1 to 15 letters, numbers or underscores";
  if (handle === myXHandle.toLowerCase()) return "You can't invite yourself";
  return null;
}

/**
 * What a row says about the other person's token:
 * - `live`: it trades. With what it is trusted with, and whether its owner
 *   has pulled its liquidity.
 * - `sale`: it isn't live. For a connection that means its trusted sale:
 *   a member's token opens with their first connection.
 * - `unknown`: nothing is said. The market's figures aren't there yet; or
 *   the person is not a connection and their token isn't live; or the live
 *   token with their number isn't confirmed as theirs.
 *
 * The lists of people go by number. A live token's figures are put to a
 * person only where the market's own answer says Bench has confirmed whose
 * that token is on the chain (`ownerConfirmed`), as the Trade page and a
 * token's page do (app/lib/market/trade-rows.ts: ownerOf).
 */
export type TokenStage =
  | { kind: "live"; pulled: boolean; trustedWith: MarketAmount }
  | { kind: "sale" }
  | { kind: "unknown" };

export function stageOf(
  tokenNumber: number,
  /** The live tokens by number; null while they aren't loaded. */
  live: ReadonlyMap<number, MarketToken> | null,
  /** Whether the two are connected: the other's token then exists, or is being opened. */
  connected: boolean
): TokenStage {
  if (!live) return { kind: "unknown" };
  const token = live.get(tokenNumber);
  if (token)
    return token.ownerConfirmed
      ? {
          kind: "live",
          pulled: token.pulls > 0,
          trustedWith: token.trustedWith,
        }
      : { kind: "unknown" };
  return connected ? { kind: "sale" } : { kind: "unknown" };
}

/**
 * The button on a connection's row (docs/connections-and-approvals.md,
 * section 1): Buy once the token is live, Deposit while it isn't. Both lead
 * to the token's page, which knows the sale's state and says so, and whose
 * back link then leads here again.
 */
export function rowAction(
  tokenNumber: number,
  stage: TokenStage
): { label: "Trade" | "Deposit"; href: string } | null {
  if (stage.kind === "unknown") return null;
  return {
    // "Trade" since 2026-11-14, as the user's design has it.
    label: stage.kind === "live" ? "Trade" : "Deposit",
    href: `/token/${tokenNumber}?from=connect`,
  };
}

/** What a pop-up asks before an invite is sent or accepted: neither can be undone. */
export type ConnectConfirm = {
  title: string;
  intro: string;
  /** What follows, one line each. */
  points: string[];
  confirmLabel: string;
  busyLabel: string;
};

/**
 * What both get once two people are connected
 * (docs/connections-and-approvals.md, section 1), in the user's words of
 * 2026-11-30 (UI round 10).
 */
const connectionPoints = (): string[] => [
  "You can put money into each other's Trusted Sale while it is open.",
  "You see whose token the other's is.",
  "You see which tokens the other invests in.",
];

/**
 * The pop-up before an invite goes out. What the invite itself shows (who
 * sent it, nothing of their token: decided 2026-11-27) is no longer said
 * here since 2026-11-30 (UI round 10): only what follows once it is
 * accepted.
 */
export function inviteConfirm(handle: string): ConnectConfirm {
  return {
    title: `Invite @${handle}?`,
    intro: `Once @${handle} accepts:`,
    points: connectionPoints(),
    confirmLabel: "Yes, invite",
    busyLabel: "Sending…",
  };
}

/** The pop-up before an invite is accepted. */
export function acceptConfirm(
  handle: string,
  name: string | null
): ConnectConfirm {
  return {
    title: `Connect with @${handle}?`,
    intro: `${name ?? `@${handle}`} asked to connect with you. Once you accept:`,
    points: connectionPoints(),
    confirmLabel: "Yes, accept",
    busyLabel: "Accepting…",
  };
}
