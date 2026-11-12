/**
 * What `GET /api/me` tells a signed-in member's own browser about them, and
 * what the site's layout hands the page for its first paint. Built on the
 * server from a fixed list of fields (app/lib/server/me.ts): no internal id,
 * nothing of the wallet but its address, and never anyone else's.
 */
export type MePayload = {
  /** The Bench handle, or the X handle until one is chosen. */
  handle: string;
  /** The member's own wallet: sent only to their own browser. */
  wallet: string | null;
  xHandle: string;
  benchHandle: string | null;
  /** The display name, or the name X gave at sign-in. */
  name: string | null;
  avatarUrl: string | null;
  /** The member's `TT <n>`. Also what the browser tells members apart by. */
  tokenNumber: number;
  /** In the network: a founder, or invited at least once. */
  network: boolean;
  /** Finished signing up: a Bench handle and a confirmed email. */
  onboarded: boolean;
  /** Accepted the terms as they stand now (app/lib/onboarding/terms.ts). */
  terms: boolean;
  /**
   * Published their own profile (`users.profile_published_at`, set once and
   * for good): everyone sees who is behind their token. Not whether they
   * have pulled, which makes a profile public too: that is the chain's to say.
   */
  published: boolean;
};
