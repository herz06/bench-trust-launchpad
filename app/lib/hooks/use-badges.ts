"use client";

import { useEffect, useSyncExternalStore } from "react";
import useSWR, { type Revalidator, type RevalidatorOptions } from "swr";
import {
  depositorsMarkLowered,
  invitesSeenMark,
  newDepositors,
  newInvites,
  seenKey,
  seenMarkOf,
  type BadgeCount,
  type SeenKind,
} from "../badges/seen";
import { fetchConnections } from "../connections/client";
import { CONNECTIONS_PAGE_SIZE } from "../connections/screen";
import { fetchSaleParticipants, MarketRequestError } from "../market/client";
import type { MePayload } from "../session/types";

/**
 * The header's small numbers (app/lib/badges/seen.ts), read in the
 * member's browser: their invitations and their trusted sale's depositors,
 * every 30 seconds while a page shows the header, and when the tab comes
 * back into view. What was seen is kept in this browser's localStorage.
 */

/** How often the header asks again. */
export const BADGES_POLL_MS = 30_000;

/** Said in this tab when a mark changes; other tabs hear the storage event. */
const SEEN_EVENT = "bench:seen";

function readMark(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    // Storage refused (a private window, say): nothing counts as seen.
    return null;
  }
}

/** Keeps `mark` as what the member has seen of `kind`. */
function writeMark(kind: SeenKind, tokenNumber: number, mark: number): void {
  try {
    const key = seenKey(kind, tokenNumber);
    if (window.localStorage.getItem(key) === String(mark)) return;
    window.localStorage.setItem(key, String(mark));
    window.dispatchEvent(new Event(SEEN_EVENT));
  } catch {
    // Storage refused or full: the badge goes on counting as before.
  }
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  window.addEventListener(SEEN_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(SEEN_EVENT, onChange);
  };
}

/** The kept mark of `kind`, kept up to date across this browser's tabs; null for none. */
function useSeenMark(
  kind: SeenKind,
  tokenNumber: number | null
): number | null {
  const raw = useSyncExternalStore(
    subscribe,
    () => (tokenNumber === null ? null : readMark(seenKey(kind, tokenNumber))),
    () => null
  );
  return seenMarkOf(raw);
}

/** After a request that failed, the next one: one poll later. */
function retryWithNextPoll(
  _error: unknown,
  _key: string,
  _config: unknown,
  revalidate: Revalidator,
  options: Required<RevalidatorOptions>
) {
  setTimeout(() => void revalidate(options), BADGES_POLL_MS);
}

/** As above, but not for a sale that isn't there: a live token has depositors no more. */
function retryUnlessNoSale(
  error: unknown,
  key: string,
  config: unknown,
  revalidate: Revalidator,
  options: Required<RevalidatorOptions>
) {
  if (error instanceof MarketRequestError && error.code === "not_found") return;
  retryWithNextPoll(error, key, config, revalidate, options);
}

/** The Connections page's first lists: the header asks the same, so the page opens with them. */
const FIRST_LISTS = {
  received: CONNECTIONS_PAGE_SIZE,
  sent: CONNECTIONS_PAGE_SIZE,
  connected: CONNECTIONS_PAGE_SIZE,
};

/**
 * The header's two counts for the signed-in member, null where there is
 * none to show: on a page that is the one counted (it clears the count),
 * for a member outside the network (no invitations to answer, no sale),
 * and until the first answer.
 */
export function useHeaderBadges(
  me: MePayload | null,
  shown: { invites: boolean; depositors: boolean }
): { invites: BadgeCount | null; depositors: BadgeCount | null } {
  // As the Connections page asks: once the member has finished signing up,
  // since Bench refuses them until then.
  const member =
    me?.network && me.terms && me.onboarded ? me.tokenNumber : null;
  const invitesOn = member !== null && shown.invites;
  const depositorsOn = member !== null && shown.depositors;
  const invites = useSWR(
    invitesOn
      ? ([
          "connections",
          FIRST_LISTS.received,
          FIRST_LISTS.sent,
          FIRST_LISTS.connected,
        ] as const)
      : null,
    () => fetchConnections(FIRST_LISTS),
    {
      refreshInterval: BADGES_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryWithNextPoll,
    }
  );
  const sale = useSWR(
    depositorsOn ? (["market", "participants", member] as const) : null,
    ([, , number]) => fetchSaleParticipants(number),
    {
      refreshInterval: BADGES_POLL_MS,
      revalidateOnFocus: true,
      onErrorRetry: retryUnlessNoSale,
    }
  );
  const invitesSeen = useSeenMark("invites", member);
  const depositorsSeen = useSeenMark("depositors", member);
  const total = depositorsOn ? sale.data?.total : undefined;
  useEffect(() => {
    if (member === null || total === undefined) return;
    const lowered = depositorsMarkLowered(total, depositorsSeen);
    if (lowered !== null) writeMark("depositors", member, lowered);
  }, [member, total, depositorsSeen]);
  return {
    invites:
      invitesOn && invites.data
        ? newInvites(
            invites.data.received,
            invites.data.totals.received,
            invitesSeen
          )
        : null,
    depositors:
      depositorsOn && sale.data
        ? newDepositors(sale.data.total, depositorsSeen)
        : null,
  };
}

/** The Connections page has shown `received` to the member: what came in up to its newest is seen. */
export function useInvitesSeen(
  tokenNumber: number | null,
  received: readonly { at: number }[] | null
): void {
  const kept = useSeenMark("invites", tokenNumber);
  useEffect(() => {
    if (tokenNumber === null || received === null) return;
    const mark = invitesSeenMark(received, kept);
    if (mark !== null && mark !== kept) writeMark("invites", tokenNumber, mark);
  }, [tokenNumber, received, kept]);
}

/** The owner's profile has shown `total` depositors: that many are seen. */
export function useDepositorsSeen(
  tokenNumber: number | null,
  total: number | null
): void {
  const kept = useSeenMark("depositors", tokenNumber);
  useEffect(() => {
    if (tokenNumber === null || total === null || total === kept) return;
    writeMark("depositors", tokenNumber, total);
  }, [tokenNumber, total, kept]);
}
