/**
 * The X lookup against the real service: what TwittrAPI answers to the
 * requests the Connections page makes, through the server's own client
 * (app/lib/server/x-directory.ts; docs/docs-index.md, step 63).
 *
 *   npm run check:x-lookup [-- <handle> ...] [--search <text>] [--raw]
 *
 * The dev server can't show this: with the fake X login (TURNKEY_FAKE=1)
 * its accounts are the fake login's, whatever key there is. This asks
 * TwittrAPI itself:
 * - the key's balance (free);
 * - a handle that an account holds, and that account's picture in the size
 *   the site shows;
 * - a handle nobody holds, made up anew at each run: it must come as "no
 *   such account", not as a failure;
 * - a handle of one character, which TwittrAPI's documentation says it
 *   refuses: what comes is said, and doesn't count;
 * - searches: a handle, a name of two words, a name with an apostrophe, and
 *   a text nobody is called, which must come as nobody, not as a failure.
 * Handles given as arguments are looked up besides (a suspended account,
 * say), and each `--search` text is searched for; what comes is said, with
 * the start of the answer as it came. `--raw` shows that start for every
 * request.
 *
 * Reads only. TWITTRAPI_API_KEY comes from .env.local and is never printed.
 * About ten requests at $0.0001 each. Exit code 0 when everything came as
 * expected; 1 when something didn't; 2 when the check couldn't start or
 * TwittrAPI refuses the key.
 */
import {
  createXDirectory,
  XDirectoryError,
  type XAccount,
} from "../../app/lib/server/x-directory";

const USAGE =
  "usage: npm run check:x-lookup [-- <handle> ...] [--search <text>] [--raw]";
const API_URL = "https://api.twittrapi.com";
/** An account that is there: X's own for developers. */
const KNOWN_HANDLE = "XDevelopers";
/** How much of an answer is shown. */
const SHOWN_LENGTH = 700;

const handles: string[] = [];
const searches: string[] = [];
let raw = false;
const given = process.argv.slice(2);
for (let i = 0; i < given.length; i++) {
  const argument = given[i];
  if (argument === "--raw") raw = true;
  else if (argument === "--search" && i + 1 < given.length)
    searches.push(given[++i]);
  else if (argument.startsWith("--")) {
    console.error(`Unknown option ${argument}\n${USAGE}`);
    process.exit(2);
  } else handles.push(argument);
}

const apiKey = process.env.TWITTRAPI_API_KEY?.trim() ?? "";
if (!apiKey) {
  console.error("TWITTRAPI_API_KEY isn't set (.env.local)");
  process.exit(2);
}

/** The last answer as it came: the client itself keeps nothing of one that fails. */
type Answer = { status: number; body: string };
const seen: { last: Answer | null } = { last: null };
const watched = (async (url: string | URL | Request, init?: RequestInit) => {
  const response = await fetch(url, init);
  const body = await response
    .clone()
    .text()
    .catch(() => "");
  seen.last = { status: response.status, body };
  return response;
}) as typeof fetch;
const directory = createXDirectory({ apiKey, fetch: watched });

/** The start of the last answer, without the key should it repeat it. */
const shown = () => {
  const { last } = seen;
  return last === null
    ? "      (no answer)"
    : `      HTTP ${last.status}  ${last.body.replaceAll(apiKey, "<key>").replace(/\s+/g, " ").slice(0, SHOWN_LENGTH)}`;
};
/** The last answer's status, for a line that names a failure. */
const status = () => (seen.last ? ` (HTTP ${seen.last.status})` : "");

let unexpected = 0;
/** One line a request; an answer that isn't as expected is shown as it came. */
function say(as: "ok" | "note" | "unexpected", line: string, show = false) {
  if (as === "unexpected") unexpected++;
  console.log(
    `${as === "ok" ? "ok        " : as === "note" ? "note      " : "UNEXPECTED"}  ${line}`
  );
  if (raw || show || as === "unexpected") console.log(shown());
}

type Outcome<T> = { ms: number } & (
  { answer: T } | { failed: XDirectoryError["reason"] | "error" }
);
/** One call of the client, timed. Its own log line says why it failed. */
async function timed<T>(call: () => Promise<T>): Promise<Outcome<T>> {
  seen.last = null;
  const started = performance.now();
  try {
    const answer = await call();
    return { ms: Math.round(performance.now() - started), answer };
  } catch (error) {
    return {
      ms: Math.round(performance.now() - started),
      failed: error instanceof XDirectoryError ? error.reason : "error",
    };
  }
}

const account = (found: XAccount) =>
  `id ${found.id}, @${found.handle}, "${found.name}", ${found.followers ?? "no"} followers`;
const random = (length: number) =>
  Array.from(
    { length },
    () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]
  ).join("");

/** The key's balance. A key that is refused ends the check. */
async function balance() {
  try {
    const response = await fetch(`${API_URL}/balance`, {
      headers: { "X-API-KEY": apiKey },
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    if ([401, 403, 404].includes(response.status)) {
      console.error(`TwittrAPI refuses the key (${response.status})`);
      process.exit(2);
    }
    const body = (await response.json().catch(() => null)) as {
      balance?: unknown;
    } | null;
    console.log(
      typeof body?.balance === "number"
        ? `note        balance: $${body.balance.toFixed(2)}`
        : `note        balance: no answer that is one (${response.status})`
    );
  } catch {
    console.log("note        balance: TwittrAPI couldn't be reached");
  }
}

/** Whether a picture's address gives a picture. */
async function isPicture(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    void response.body?.cancel().catch(() => {});
    return (
      response.ok &&
      (response.headers.get("content-type") ?? "").startsWith("image/")
    );
  } catch {
    return false;
  }
}

await balance();

// A handle that an account holds.
const known = await timed(() => directory.byHandle(KNOWN_HANDLE));
if ("failed" in known)
  say("unexpected", `lookup @${KNOWN_HANDLE}: ${known.failed}, ${known.ms} ms`);
else if (known.answer === null)
  say("unexpected", `lookup @${KNOWN_HANDLE}: no such account, ${known.ms} ms`);
else {
  say(
    "ok",
    `lookup @${KNOWN_HANDLE}: ${account(known.answer)}, ${known.ms} ms`
  );
  const picture = known.answer.avatarUrl;
  if (picture === null) say("unexpected", "its picture: none");
  else if (await isPicture(picture))
    console.log(`ok          its picture: ${picture}`);
  else {
    unexpected++;
    console.log(`UNEXPECTED  its picture doesn't load: ${picture}`);
  }
}

// A handle nobody holds.
const nobody = `zq${random(13)}`;
const missing = await timed(() => directory.byHandle(nobody));
if ("failed" in missing)
  say(
    "unexpected",
    `lookup @${nobody} (made up): ${missing.failed}, ${missing.ms} ms`
  );
else if (missing.answer === null)
  say("ok", `lookup @${nobody} (made up): no such account, ${missing.ms} ms`);
else
  say(
    "unexpected",
    `lookup @${nobody} (made up): ${account(missing.answer)}, ${missing.ms} ms`
  );

// A handle of one character: its documentation says it refuses those.
const short = await timed(() => directory.byHandle("a"));
say(
  "note",
  `lookup @a (one character): ${
    "failed" in short
      ? `${short.failed}${status()}`
      : short.answer === null
        ? "no such account"
        : account(short.answer)
  }, ${short.ms} ms`
);

/** One search: `some` says whether accounts are expected, or nobody. */
async function search(text: string, some: boolean | null) {
  const found = await timed(() => directory.search(text));
  const about = `search "${text}"`;
  if ("failed" in found) {
    const why =
      seen.last?.status === 402
        ? " (HTTP 402: its searches answer only once the account has been topped up)"
        : status();
    return say(
      some === null ? "note" : "unexpected",
      `${about}: ${found.failed}${why}, ${found.ms} ms`,
      true
    );
  }
  const names = found.answer.map(({ handle }) => `@${handle}`).join(" ");
  const line = `${about}: ${found.answer.length === 0 ? "nobody" : `${found.answer.length} accounts: ${names}`}${seen.last?.status === 200 ? "" : status()}, ${found.ms} ms`;
  say(
    some === null || some === found.answer.length > 0 ? "ok" : "unexpected",
    line,
    some === null
  );
}

await search(KNOWN_HANDLE, true);
await search("khan academy", true);
await search("o'neil", true);
await search(`zq${random(12)} ${random(9)}`, false);

// What was asked for besides: said as it comes.
for (const handle of handles) {
  const looked = await timed(() => directory.byHandle(handle));
  say(
    "note",
    `lookup ${handle}: ${
      "failed" in looked
        ? looked.failed
        : looked.answer === null
          ? "no such account"
          : account(looked.answer)
    }, ${looked.ms} ms`,
    true
  );
}
for (const text of searches) await search(text, null);

console.log(
  unexpected === 0
    ? "Everything came as expected."
    : `${unexpected} not as expected: see above.`
);
process.exit(unexpected === 0 ? 0 : 1);
