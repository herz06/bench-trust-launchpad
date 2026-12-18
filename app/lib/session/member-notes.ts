/**
 * What this browser keeps in its localStorage that names a member's wallet
 * or passkeys, cleared at sign-out (the verification round's N-28;
 * docs/connections-and-approvals.md, Hidden wallets, rule 2), so that on a
 * shared browser the next person learns nothing of who used it:
 *
 * - `bench-passkeys:<wallet>`: the pull-key note of the passkeys a browser
 *   created. Nothing writes or reads it since one passkey per member
 *   (2026-11-28): a leftover goes.
 * - `bench-sign-in-passkeys`: the sign-in passkeys this browser made or used
 *   (app/lib/passkeys/settings-client.ts).
 * - `bench:portfolio-costs:…:<wallet>`: what the wallet's tokens cost
 *   (app/lib/portfolio/cost-store.ts), a cache the next visit reads again.
 * - `bench-buy-warning-hidden`: "Don't show this again" before a buy
 *   (app/lib/trade/buy-warning.ts; since 2026-11-30).
 * - `bench-deposit-warning-hidden`: the same before a deposit into a
 *   trusted sale (since 2026-12-02).
 *
 * The slippage setting stays: it names nobody
 * (docs/creator-withdrawal-model.md, Trading). So does the note of which
 * terms this browser accepted before signing in
 * (app/lib/onboarding/visitor-terms.ts), and the note of which theme's
 * chart this browser keeps (`bench-chart-memory`,
 * app/lib/market/chart-memory.ts): one word, and what it tells of,
 * GeckoTerminal's own memory of the chart, stays as well.
 */

/** Items whose name starts with one of these. */
export const MEMBER_NOTE_PREFIXES: readonly string[] = [
  "bench-passkeys:",
  "bench:portfolio-costs:",
];
/** Items of exactly these names. */
export const MEMBER_NOTE_KEYS: readonly string[] = [
  "bench-sign-in-passkeys",
  // "Don't show this again" before a buy, and before a deposit
  // (app/lib/trade/buy-warning.ts): the next person on a shared browser
  // reads the warnings again.
  "bench-buy-warning-hidden",
  "bench-deposit-warning-hidden",
];

/** What clearing needs of `localStorage`: tests pass their own. */
export type NoteStorage = Pick<Storage, "length" | "key" | "removeItem">;

function browserStorage(): NoteStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Removes every member note (above) from `storage`. A browser without storage, or one that blocks it, keeps nothing to clear. */
export function forgetMemberNotes(
  storage: NoteStorage | null = browserStorage()
): void {
  if (!storage) return;
  try {
    const names: string[] = [];
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (
        name !== null &&
        (MEMBER_NOTE_KEYS.includes(name) ||
          MEMBER_NOTE_PREFIXES.some((prefix) => name.startsWith(prefix)))
      )
        names.push(name);
    }
    for (const name of names) storage.removeItem(name);
  } catch {
    // Storage blocked midway: what is left is what a browser kept.
  }
}
