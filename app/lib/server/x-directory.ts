import "server-only";
import { z } from "zod";
import { xHandleSchema } from "../x-handle";

/**
 * X accounts by their handle, from twitterapi.io: who an invite goes to. An
 * invite is addressed to the X account id that a lookup of the handle gives,
 * never to an id the browser sends (docs/connections-and-approvals.md,
 * section 1), so what this module answers decides who is invited.
 *
 * - **`byHandle` asks every time.** A handle can change owners, and an
 *   invite must go to whoever holds it now, so nothing of it is kept: not
 *   an account, and not that there was none.
 * - **`search` is for suggestions while a member types.** Its answers are
 *   kept for 15 minutes per query, for at most 500 queries, and those who
 *   ask for the same at the same time share one request. Nobody is invited
 *   from a suggestion: the invite looks its handle up again.
 * - **An answer is taken as an account only if it is one.** Its id must be
 *   a number as X writes one, and its handle a handle; `byHandle` also takes
 *   no answer about another handle than the one asked for. Anything else is
 *   `unavailable`, never an account with a field made up. Only what is
 *   shown beside an account may be missing: without a name it is called by
 *   its handle, and it then has no picture or no follower count. A search
 *   leaves out an account whose handle is none.
 * - **"No such account" is said only where twitterapi.io says it:** a 404,
 *   its `status: "error"` with the words "not found", or an account it
 *   marks as unavailable (suspended, say: nobody can sign in with it). Any
 *   other error it reports in an answer is `unavailable`, and logged: a
 *   member is never told that an account doesn't exist because the lookup
 *   was out of order.
 * - **What is kept of an account is bounded:** a name is cut at X's own
 *   50 characters, and a picture's address longer than 500 is left out. An
 *   invite keeps both for good.
 * - **After a 429 the request is tried once more**, after a wait: the free
 *   plan takes one request every 5 seconds. A second 429 is `rate_limited`.
 * - **The key goes into the request's header and nowhere else.** A failure
 *   is logged as fixed words and a status
 *   (`[x-directory] lookup failed: unavailable 503`), and the error that
 *   leaves here says the same and no more: what twitterapi.io or the
 *   network said is dropped, since it could repeat the key or the request's
 *   address, and the address names the handle a member asked for.
 */

const API_URL = "https://api.twitterapi.io/twitter/user";

/** How long twitterapi.io gets to answer one request. */
export const X_LOOKUP_TIMEOUT_MS = 8_000;
/** The wait after a 429 that names no usable one: a little over the free plan's 5 seconds. */
export const X_RATE_LIMIT_WAIT_MS = 5_200;
/** The longest wait after a 429, whatever it asks for: a member is waiting for the answer. */
export const X_RATE_LIMIT_MAX_WAIT_MS = 6_000;
/** How long a search's answer is kept. */
export const X_SEARCH_KEEP_MS = 15 * 60_000;
/** How many searches' answers are kept at the most. */
export const X_SEARCH_KEEP_QUERIES = 500;
/** How many accounts a search answers with at the most. */
export const X_SEARCH_MAX_ACCOUNTS = 8;
/** The longest text that is searched for: X's longest name. */
export const X_SEARCH_MAX_LENGTH = 50;
/** The longest name kept of an account: X's own limit for a name. */
export const X_NAME_MAX_LENGTH = 50;
/** The longest picture address kept of an account. X's own are about 80 characters. */
export const X_PICTURE_MAX_LENGTH = 500;

/** An X account, as the lookup gives it. */
export type XAccount = {
  /** X's numeric account id: what an invite is addressed to. */
  id: string;
  /** Lowercase, without "@". */
  handle: string;
  name: string;
  avatarUrl: string | null;
  followers: number | null;
};

export class XDirectoryError extends Error {
  constructor(
    readonly reason: "rate_limited" | "unavailable" | "not_configured"
  ) {
    // The reason and nothing of the request: this may be logged by whoever catches it.
    super(`The X lookup failed: ${reason}`);
    this.name = "XDirectoryError";
  }
}

export type XDirectory = {
  /** The account that holds `handle` now; null if there is none. Rejects with XDirectoryError if the lookup itself failed. Never cached: an invite must go to whoever holds the handle now. */
  byHandle(handle: string): Promise<XAccount | null>;
  /** Accounts that match what a member typed, for suggestions: at most 8, none twice. Rejects with XDirectoryError. Kept for 15 minutes per query, at most 500 queries. */
  search(query: string): Promise<XAccount[]>;
};

/** A handle as a member types it ("@Lena", " lena ") as X writes it ("lena"); null if it is none (1 to 15 of a-z, 0-9 and _). */
export function normalizeXHandle(input: string): string | null {
  // The one rule for a handle, which the sign-in reads X's own answer by too.
  const handle = xHandleSchema.safeParse(input);
  return handle.success ? handle.data : null;
}

/**
 * What a member typed as it is searched for: without "@" in front, its
 * spaces single, lowercase. null if there is nothing to ask about: fewer
 * than 2 characters, or more than X's longest name has.
 */
export function xSearchText(query: string): string | null {
  if (typeof query !== "string") return null;
  const text = query
    .trim()
    .replace(/^@/, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
  const length = Array.from(text).length;
  return length >= 2 && length <= X_SEARCH_MAX_LENGTH ? text : null;
}

/**
 * An account id as X writes one: a whole number of at most 64 bits, in
 * digits, without a zero in front. Anything else could never be the id of
 * an account that signs in, and an invite addressed to it would wait for
 * nobody, for good.
 */
const idSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
/** A text the answer may leave out. */
const optionalText = z.string().nullish();
/** A count the answer may leave out. */
const optionalCount = z.number().int().nonnegative().nullish();

/**
 * `info`'s answer (twitterapi.io's documentation, read 2026-11-12): always
 * HTTP 200 with a `status`. "success" carries the account in `data`, or,
 * for an account that can't be shown (suspended, say), `unavailable: true`
 * in its place. "error" carries the reason in `msg`: "user not found" for
 * a handle nobody holds.
 */
const infoSchema = z.object({
  status: z.string(),
  msg: z.unknown().optional(),
  data: z.unknown().optional(),
});
/** An account in `info`'s `data`. */
const infoAccountSchema = z.object({
  id: idSchema,
  userName: z.string(),
  name: optionalText,
  profilePicture: optionalText,
  followers: optionalCount,
});
/** What stands in `data` for an account that can't be shown. */
const infoUnavailableSchema = z.object({ unavailable: z.literal(true) });
/** The words of an `error` that say there is no such account. */
const NOT_FOUND = /not found|no such user|does(?:n't| not) exist/i;

/** `search`'s answer, whose accounts carry X's older field names. */
const searchSchema = z.object({
  users: z.array(
    z.object({
      id: idSchema,
      username: optionalText,
      screen_name: optionalText,
      name: optionalText,
      profile_image_url_https: optionalText,
      followers_count: optionalCount,
    })
  ),
});

/**
 * The picture's address, or null if it isn't an `https://` one. X hands out
 * a 48px picture ("_normal."); its 200px version is asked for instead, as
 * the sign-in does.
 */
function avatarOf(picture: string | null | undefined): string | null {
  if (!picture || picture.length > X_PICTURE_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(picture);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  url.pathname = url.pathname.replace(/_normal(\.[a-z0-9]+)$/i, "_200x200$1");
  return url.href;
}

/**
 * A name as it is kept: without control characters, trimmed, and cut at
 * X's own 50 characters (counted as characters, so none is cut in half).
 * "" for none.
 */
function nameOf(name: string | null | undefined): string {
  if (!name) return "";
  // Bounded before anything walks through it.
  const cleaned = name
    .slice(0, X_NAME_MAX_LENGTH * 8)
    .replace(/[\p{Cc}\p{Cs}]/gu, "")
    .trim();
  return Array.from(cleaned).slice(0, X_NAME_MAX_LENGTH).join("").trim();
}

/** The account an answer describes, or null if its handle is none. */
function accountOf(fields: {
  id: string;
  /** The handle as X spells it, capitals and all. */
  handle: string | null | undefined;
  name: string | null | undefined;
  picture: string | null | undefined;
  followers: number | null | undefined;
}): XAccount | null {
  const spelled = fields.handle?.trim() ?? "";
  const handle = normalizeXHandle(spelled);
  if (!handle) return null;
  return {
    id: fields.id,
    handle,
    // An account without a name is called by its handle, as X spells it.
    name: nameOf(fields.name) || spelled.replace(/^@/, ""),
    avatarUrl: avatarOf(fields.picture),
    followers: fields.followers ?? null,
  };
}

/** Whether `error` is a request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** The answer's status as a number and nothing else, whatever answered. */
const statusOf = (response: Response) =>
  Number.isInteger(response.status) ? response.status : 0;

/** Unread, an answer would keep its connection busy. */
const drop = (response: Response) =>
  void response.body?.cancel().catch(() => {});

/** How long to wait after a 429: what it asks for if that is a time, 6 seconds at the most. */
function retryWaitMs(response: Response): number {
  const seconds = Number(response.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(Math.ceil(seconds * 1000), X_RATE_LIMIT_MAX_WAIT_MS)
    : X_RATE_LIMIT_WAIT_MS;
}

/** Notes a failed lookup, in fixed words and a status, and makes its error. */
function failed(
  reason: XDirectoryError["reason"],
  why?: "timeout" | "unreachable" | "bad_answer" | "service_error" | number
): XDirectoryError {
  console.error(
    `[x-directory] lookup failed: ${why === undefined ? reason : `${reason} ${why}`}`
  );
  return new XDirectoryError(reason);
}

export function createXDirectory(deps: {
  /** twitterapi.io's key; "" for none: every call then rejects with "not_configured". */
  apiKey: string;
  /** Default: the global `fetch`. */
  fetch?: typeof fetch;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Default: `X_LOOKUP_TIMEOUT_MS`. */
  timeoutMs?: number;
}): XDirectory {
  const { apiKey } = deps;
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = deps.timeoutMs ?? X_LOOKUP_TIMEOUT_MS;

  /** The searches' answers, oldest first, and when each was asked for. */
  const kept = new Map<string, { accounts: XAccount[]; askedAt: number }>();
  /** The searches on their way, by what they ask for. */
  const asking = new Map<string, Promise<XAccount[]>>();

  const request = (url: string) =>
    fetchImpl(url, {
      headers: { "X-API-Key": apiKey },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
      // A redirect would carry the key to wherever it points.
      redirect: "error",
    });

  /**
   * One lookup: twitterapi.io's answer as it parses, or null where `info`
   * says 404, which is its word for no such account. Rejects with an
   * XDirectoryError and nothing else.
   */
  async function ask(
    endpoint: "info" | "search",
    parameter: "userName" | "query",
    value: string
  ): Promise<{ body: unknown } | null> {
    const url = `${API_URL}/${endpoint}?${new URLSearchParams({ [parameter]: value })}`;
    try {
      let response = await request(url);
      if (response.status === 429) {
        const wait = retryWaitMs(response);
        drop(response);
        await sleep(wait);
        response = await request(url);
      }
      if (response.ok) return { body: await response.json() };
      drop(response);
      if (response.status === 404 && endpoint === "info") return null;
      throw failed(
        response.status === 429 ? "rate_limited" : "unavailable",
        statusOf(response)
      );
    } catch (error) {
      if (error instanceof XDirectoryError) throw error;
      // No answer, or one that isn't JSON. The error's text is dropped.
      throw failed(
        "unavailable",
        timedOut(error)
          ? "timeout"
          : error instanceof SyntaxError
            ? "bad_answer"
            : "unreachable"
      );
    }
  }

  /** One search asked of twitterapi.io, and its answer kept. */
  async function lookUp(text: string): Promise<XAccount[]> {
    const askedAt = now();
    const answer = searchSchema.safeParse(
      (await ask("search", "query", text))?.body
    );
    if (!answer.success) throw failed("unavailable", "bad_answer");
    const accounts: XAccount[] = [];
    const ids = new Set<string>();
    const handles = new Set<string>();
    for (const user of answer.data.users) {
      if (accounts.length === X_SEARCH_MAX_ACCOUNTS) break;
      const account = accountOf({
        id: user.id,
        handle: [user.username, user.screen_name].find((name) => name?.trim()),
        name: user.name,
        picture: user.profile_image_url_https,
        followers: user.followers_count,
      });
      // One whose handle is none is left out; so is one that is there already.
      if (!account || ids.has(account.id) || handles.has(account.handle))
        continue;
      ids.add(account.id);
      handles.add(account.handle);
      accounts.push(account);
    }
    // Room for this one: a Map keeps its entries in the order they were put
    // in, so the first is the oldest. (This query has no entry now: a kept
    // answer is either served or, once its time is up, dropped before asking.)
    for (const oldest of kept.keys()) {
      if (kept.size < X_SEARCH_KEEP_QUERIES) break;
      kept.delete(oldest);
    }
    kept.set(text, { accounts, askedAt });
    return accounts;
  }

  /** Copies: what a caller does to an answer changes nothing that is kept. */
  const copies = (accounts: XAccount[]) =>
    accounts.map((account) => ({ ...account }));

  return {
    async byHandle(input) {
      if (!apiKey) throw failed("not_configured");
      const handle = normalizeXHandle(input);
      // What can't be a handle is held by nobody: nothing to ask.
      if (!handle) return null;
      const found = await ask("info", "userName", handle);
      if (!found) return null;
      const answer = infoSchema.safeParse(found.body);
      if (!answer.success) throw failed("unavailable", "bad_answer");
      if (answer.data.status === "error") {
        // Nobody holds the handle, in the service's own words. Any other
        // error it reports this way is the lookup's, not the handle's.
        const { msg } = answer.data;
        if (typeof msg === "string" && NOT_FOUND.test(msg)) return null;
        throw failed("unavailable", "service_error");
      }
      if (answer.data.status !== "success")
        throw failed("unavailable", "bad_answer");
      // An account that can't be shown: nobody signs in with it.
      if (infoUnavailableSchema.safeParse(answer.data.data).success)
        return null;
      const parsed = infoAccountSchema.safeParse(answer.data.data);
      if (!parsed.success) throw failed("unavailable", "bad_answer");
      const { data } = parsed;
      const account = accountOf({
        id: data.id,
        handle: data.userName,
        name: data.name,
        picture: data.profilePicture,
        followers: data.followers,
      });
      // An answer about another handle isn't the account that holds this one.
      if (account?.handle !== handle) throw failed("unavailable", "bad_answer");
      return account;
    },

    async search(query) {
      if (!apiKey) throw failed("not_configured");
      const text = xSearchText(query);
      if (text === null) return [];
      const last = kept.get(text);
      if (last) {
        const age = now() - last.askedAt;
        // A clock that was set back mustn't keep an old answer alive.
        if (age >= 0 && age < X_SEARCH_KEEP_MS) return copies(last.accounts);
        kept.delete(text);
      }
      let asked = asking.get(text);
      if (!asked) {
        asked = lookUp(text).finally(() => asking.delete(text));
        asking.set(text, asked);
      }
      return copies(await asked);
    },
  };
}
