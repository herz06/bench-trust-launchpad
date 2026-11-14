"use client";

import type { KnownPerson } from "@/app/lib/identity/types";
import { ruggedLabel, ruggedRing } from "@/app/lib/market/rugged";
import { handleOf } from "@/app/lib/people/join";
import { AnonAvatar, Avatar } from "./bench-ui";

/**
 * A token's image: its owner's picture where the viewer may see them, a
 * blank one otherwise. Once the owner has pulled the token's liquidity it
 * carries a red circle, for good, and a darker red one from the second
 * pull on; on hover it says how often, or that the owner never has
 * (decided 2026-11-14; docs/docs-index.md, step 9). The image carries the
 * same words for whoever can't see it.
 */
export function TokenAvatar({
  owner,
  pulls,
  size = "",
}: {
  owner: KnownPerson | null;
  /** How often the owner has pulled the token's liquidity; 0 for a token that isn't live. */
  pulls: number;
  size?: string;
}) {
  const avatar = owner ? (
    <Avatar handle={`@${handleOf(owner)}`} url={owner.avatarUrl} size={size} />
  ) : (
    <AnonAvatar size={size} />
  );
  const ring = ruggedRing(pulls);
  const label = ruggedLabel(pulls);
  return (
    <span
      className={`av-rug${ring === "none" ? "" : ring === "once" ? " av-pulled" : " av-pulled av-pulled-more"}`}
      role="img"
      aria-label={label}
      title={label}
    >
      {avatar}
    </span>
  );
}
