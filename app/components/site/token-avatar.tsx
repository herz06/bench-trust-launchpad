"use client";

import type { KnownPerson } from "@/app/lib/identity/types";
import { handleOf } from "@/app/lib/people/join";
import { AnonAvatar, Avatar } from "./bench-ui";

/**
 * A token's image: its owner's picture where the viewer may see them, a
 * blank one otherwise. Once the owner has pulled the token's liquidity it
 * carries a red circle, for good (docs/docs-index.md, step 9). The circle
 * says it without words, so the image carries the sentence for whoever
 * can't see it.
 */
export function TokenAvatar({
  owner,
  pulled,
  size = "",
}: {
  owner: KnownPerson | null;
  pulled: boolean;
  size?: string;
}) {
  const avatar = owner ? (
    <Avatar handle={`@${handleOf(owner)}`} url={owner.avatarUrl} size={size} />
  ) : (
    <AnonAvatar size={size} />
  );
  if (!pulled) return avatar;
  return (
    <span className="av-pulled" role="img" aria-label="has pulled liquidity">
      {avatar}
    </span>
  );
}
