import "server-only";
import { users } from "@bench-network/db";
import { asc, like } from "drizzle-orm";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { fakeXUserId } from "./fake-turnkey.dev";
import {
  normalizeXHandle,
  X_SEARCH_MAX_ACCOUNTS,
  XDirectoryError,
  xSearchText,
  type XAccount,
  type XDirectory,
} from "./x-directory";

/**
 * The fake X login's accounts (dev builds with TURNKEY_FAKE=1 only; this
 * file is `*.dev.ts`). It stands in for TwittrAPI (x-directory.ts) where
 * X itself is the fake login's page: there every handle is an account, with
 * the id the fake login signs it in under (`fake_<handle>`), so an invite
 * sent to a handle reaches whoever signs in with it. TwittrAPI would
 * answer with X's real accounts, whose ids no fake login ever has.
 *
 * Nothing is asked of anyone outside: a search reads the handles of the
 * members who signed up with the fake login from Bench's own database.
 * scripts/check-production-build.mjs fails a production build that contains
 * this file.
 */

/** The marker scripts/check-production-build.mjs looks for: a production build must never contain the fake accounts. */
export const FAKE_X_DIRECTORY_KEY = "bench-fake-x-directory-v1";

function assertFake() {
  if (process.env.NODE_ENV === "production" || !serverEnv.TURNKEY_FAKE) {
    throw new Error(
      `The fake X accounts (${FAKE_X_DIRECTORY_KEY}) need TURNKEY_FAKE=1 in a dev build`
    );
  }
}

/** The fake login's account for a handle: what its sign-in gives (fake-turnkey.dev.ts). */
const fakeAccount = (handle: string): XAccount => ({
  id: fakeXUserId(handle),
  handle,
  name: `Fake ${handle}`,
  avatarUrl: null,
  followers: null,
});

/**
 * How long the dev server's searches wait before they answer: TwittrAPI's
 * median answer to a search by its own count (twittrapi.com/llms.txt, read
 * 2026-12-19: "search 840 ms"; Bench hasn't measured it). The Connections
 * page then shows its "Searching X accounts…" row as members see it on the
 * live site.
 */
export const FAKE_SEARCH_WAIT_MS = 840;

export function createFakeXDirectory(deps: {
  /** The X handles of the members who signed up with the fake login (their x_user_id starts with "fake_"), lowercase. */
  memberHandles(): Promise<string[]>;
  /** How long a search waits before it answers; none by default. */
  searchWaitMs?: number;
}): XDirectory {
  assertFake();
  return {
    /** With the fake login every handle is an account. */
    async byHandle(input) {
      const handle = normalizeXHandle(input);
      return handle ? fakeAccount(handle) : null;
    },

    /**
     * The members whose handle starts with what was typed, in the order
     * they are given, then what was typed itself if it is a handle: at most
     * 8, none twice. Nothing for what the real search wouldn't ask about.
     */
    async search(query) {
      const text = xSearchText(query);
      if (text === null) return [];
      const wait = deps.searchWaitMs ?? 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      let members: string[];
      try {
        members = await deps.memberHandles();
      } catch {
        // As the real lookup fails: a fixed line, and nothing of the error.
        console.error("[x-directory] dev: the members can't be read");
        throw new XDirectoryError("unavailable");
      }
      const found = new Set<string>();
      for (const member of members) {
        const handle = normalizeXHandle(member);
        if (handle?.startsWith(text)) found.add(handle);
      }
      const typed = normalizeXHandle(text);
      if (typed) found.add(typed);
      return [...found].slice(0, X_SEARCH_MAX_ACCOUNTS).map(fakeAccount);
    },
  };
}

/**
 * The X handles of the members who signed up with the fake login,
 * lowercase, in the handles' order. Dev members seeded another way
 * (`dev_<handle>`) and real ones are not among them: no fake login signs in
 * as them.
 */
export async function fakeLoginHandles(
  database: Database = db
): Promise<string[]> {
  assertFake();
  const rows = await database
    .select({ xHandle: users.xHandle })
    .from(users)
    // "\_" is an underscore itself: alone it would stand for any character.
    .where(like(users.xUserId, "fake\\_%"))
    .orderBy(asc(users.xHandle));
  return rows.map((row) => row.xHandle.toLowerCase());
}

/**
 * The fake X login's accounts for this server: its members come from the
 * database. `searchWaitMs`: how long a search waits before it answers (the
 * dev server's: FAKE_SEARCH_WAIT_MS).
 */
export function fakeXDirectory(
  database: Database = db,
  searchWaitMs = 0
): XDirectory {
  return createFakeXDirectory({
    memberHandles: () => fakeLoginHandles(database),
    searchWaitMs,
  });
}
