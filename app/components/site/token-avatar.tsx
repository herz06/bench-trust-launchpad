"use client";

import { CLOSING_SOON_LABEL } from "@/app/lib/closing-soon/screen";
import type { KnownPerson } from "@/app/lib/identity/types";
import { ruggedLabel, ruggedRing } from "@/app/lib/market/rugged";
import { handleOf } from "@/app/lib/people/join";
import { Avatar, TokenImage } from "./bench-ui";

/**
 * A token's image: its owner's picture where the viewer may see them, the
 * token's own image otherwise (the user, 2026-12-02: "a token without a
 * connection should show the token image instead of the ?"; a blank one
 * until then). Once the owner has pulled the token's liquidity it
 * carries a red circle, for good, and a darker red one from the second
 * pull on; on hover it says how often, or that the owner never has
 * (decided 2026-11-14; docs/docs-index.md, step 9). The image carries the
 * same words for whoever can't see it.
 *
 * In a connection's row, an owner who is closing their trusted sale soon
 * has a small green circle instead, for 3 days, and says so on hover
 * (decided 2026-11-27; app/lib/closing-soon/screen.ts). The two never
 * meet: a token is pulled only once it is live, and the circle shows only
 * while its sale runs.
 */
export function TokenAvatar({
  owner,
  pulls,
  size = "",
  closingSoon = false,
}: {
  owner: KnownPerson | null;
  /** How often the owner has pulled the token's liquidity; 0 for a token that isn't live. */
  pulls: number;
  size?: string;
  /** Whether the owner's "closing soon" shows to this viewer (closing-soon/screen.ts: closingSoonShown). */
  closingSoon?: boolean;
}) {
  const avatar = owner ? (
    <Avatar handle={`@${handleOf(owner)}`} url={owner.avatarUrl} size={size} />
  ) : (
    <TokenImage size={size} />
  );
  const ring = ruggedRing(pulls);
  const closing = closingSoon && ring === "none";
  const label = closing ? CLOSING_SOON_LABEL : ruggedLabel(pulls);
  return (
    <span
      className={`av-rug${ring === "none" ? "" : ring === "once" ? " av-pulled" : " av-pulled av-pulled-more"}${closing ? " av-closing" : ""}`}
      role="img"
      aria-label={label}
      title={label}
    >
      {avatar}
    </span>
  );
}
