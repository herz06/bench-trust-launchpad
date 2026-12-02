/**
 * The small numbers in the header (the user, 2026-12-02): on Connections,
 * the invitations that came in since the member last opened Connections;
 * on their profile, the people who deposited into their trusted sale since
 * they last opened their profile. Opening the page clears its number.
 *
 * What was seen is kept in this browser (localStorage), per member: Bench
 * stores nothing of it, so another browser counts on its own. Until a page
 * has been opened in a browser, everything waiting counts as new there.
 * Pure, and no server-only code; app/lib/hooks/use-badges.ts reads and
 * writes the browser's side.
 */

/** What is kept, per member (their token number). */
export type SeenKind = "invites" | "depositors";

/** Where the mark of `kind` is kept for the member with `tokenNumber`. */
export function seenKey(kind: SeenKind, tokenNumber: number): string {
  return `bench.seen.${kind}.${tokenNumber}`;
}

/** A kept mark as a whole number from 0; null for none, or for anything else. */
export function seenMarkOf(raw: string | null): number | null {
  if (raw === null || !/^[0-9]{1,15}$/.test(raw)) return null;
  return Number(raw);
}

/** A badge's count: how many, and whether there may be more than the answer listed. */
export type BadgeCount = { count: number; more: boolean };

/**
 * The invitations that came in after `seenAt` (Unix seconds: the newest
 * one the member had in front of them on the Connections page; null if
 * they haven't opened it in this browser). `received` is the newest first,
 * as many as the answer holds, and `total` how many wait in all: where
 * every one listed is new and more wait, there may be more new ones.
 */
export function newInvites(
  received: readonly { at: number }[],
  total: number,
  seenAt: number | null
): BadgeCount {
  const count = received.filter(
    (invite) => seenAt === null || invite.at > seenAt
  ).length;
  return {
    count,
    more: count > 0 && count === received.length && total > received.length,
  };
}

/** The mark to keep once the Connections page has shown `received`: its newest, never lower than the one kept. */
export function invitesSeenMark(
  received: readonly { at: number }[],
  kept: number | null
): number | null {
  const newest = received.reduce<number | null>(
    (mark, invite) => (mark === null || invite.at > mark ? invite.at : mark),
    null
  );
  if (newest === null) return kept;
  return kept === null ? newest : Math.max(kept, newest);
}

/**
 * How many more people hold a deposit in the owner's trusted sale than
 * when they last opened their profile (`seenTotal`; null if they haven't
 * in this browser: then everyone counts). Counted by how many there are:
 * the participants route lists the largest 100, and the total is whole.
 */
export function newDepositors(
  total: number,
  seenTotal: number | null
): BadgeCount {
  return { count: Math.max(0, total - (seenTotal ?? 0)), more: false };
}

/**
 * The mark to keep where fewer hold a deposit than were seen: someone took
 * theirs back, which is nothing new, and whoever deposits next is. Null
 * where the kept mark stands.
 */
export function depositorsMarkLowered(
  total: number,
  seenTotal: number | null
): number | null {
  return seenTotal !== null && total < seenTotal ? total : null;
}

/** The most a badge shows in figures. */
export const BADGE_MOST = 9;

/** What a badge says: nothing for none, "9+" past nine, a "+" where there may be more. */
export function badgeLabel(badge: BadgeCount | null): string | null {
  if (!badge || badge.count <= 0) return null;
  if (badge.count > BADGE_MOST) return `${BADGE_MOST}+`;
  return badge.more ? `${badge.count}+` : String(badge.count);
}

/** What a badge says to whoever can't see it. */
export function badgeWords(kind: SeenKind, badge: BadgeCount | null): string {
  const label = badgeLabel(badge);
  if (label === null) return "";
  const one = label === "1";
  return kind === "invites"
    ? `${label} new ${one ? "invitation" : "invitations"}`
    : `${label} new ${one ? "depositor" : "depositors"}`;
}
