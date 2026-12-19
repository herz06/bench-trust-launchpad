import type { XSuggestion } from "./types";

/**
 * The invite field's suggestions while a member types (connections-view.tsx):
 * what a search is kept under, which accounts of an earlier answer still
 * fit, and the page's own memory of answers. No server-only code.
 */

/** How long the page keeps a search's answer: as long as the server keeps it (x-directory.ts: X_SEARCH_KEEP_MS). */
export const SUGGESTIONS_KEEP_MS = 15 * 60_000;
/** How many searches' answers the page keeps at the most. */
export const SUGGESTIONS_KEEP_QUERIES = 100;
/** How many accounts the list shows at the most: as many as a search answers with (x-directory.ts: X_SEARCH_MAX_ACCOUNTS). */
export const SUGGESTIONS_SHOWN = 8;

/** What the account holding a handle is kept under: "@" and the handle, which no search's text starts with (a search drops its "@"). */
export const exactKey = (handle: string) => `@${handle}`;

/**
 * The list as shown: the account that holds what is typed as a handle
 * first, then the search's, none twice, at most 8.
 */
export function withExactFirst(
  exact: XSuggestion | null,
  accounts: readonly XSuggestion[]
): XSuggestion[] {
  const rest = exact
    ? accounts.filter((account) => account.handle !== exact.handle)
    : accounts;
  return (exact ? [exact, ...rest] : [...rest]).slice(0, SUGGESTIONS_SHOWN);
}

/** What was typed as the page keeps its answer: lowercase, its spaces single. The server's own text for a search (x-directory.ts: xSearchText) drops the signs between words besides, so two texts here can be one search there. */
export const searchKey = (typed: string) =>
  typed.toLowerCase().replace(/\s+/g, " ");

/**
 * Whether an account of an earlier answer still fits what is typed now
 * (`key`, as searchKey gives it): its handle starts with it, or its name
 * holds it. Those stay in the list while the new answer is on its way, so
 * a letter more doesn't empty it.
 */
export function stillFits(account: XSuggestion, key: string): boolean {
  return (
    account.handle.startsWith(key.replace(/ /g, "")) ||
    account.name.toLowerCase().includes(key)
  );
}

/**
 * Answers by what was asked, oldest first: at most 100, each for 15
 * minutes. Typing back to an earlier text (a letter taken back, say) then
 * shows its answer at once, without asking again. X accounts for a text,
 * nothing of the member's own.
 */
export function createSuggestionsKeeper(now: () => number = Date.now) {
  const kept = new Map<string, { accounts: XSuggestion[]; at: number }>();
  return {
    /** The answer kept for `key`, if it is younger than 15 minutes. */
    get(key: string): XSuggestion[] | null {
      const answer = kept.get(key);
      if (!answer) return null;
      const age = now() - answer.at;
      // A clock that was set back mustn't keep an old answer alive.
      if (age >= 0 && age < SUGGESTIONS_KEEP_MS) return answer.accounts;
      kept.delete(key);
      return null;
    },
    keep(key: string, accounts: XSuggestion[]) {
      kept.delete(key);
      // A Map keeps its entries in the order they were put in: the first is the oldest.
      for (const oldest of kept.keys()) {
        if (kept.size < SUGGESTIONS_KEEP_QUERIES) break;
        kept.delete(oldest);
      }
      kept.set(key, { accounts, at: now() });
    },
  };
}
