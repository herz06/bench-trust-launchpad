import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createXDirectory,
  normalizeXHandle,
  X_LOOKUP_TIMEOUT_MS,
  X_NAME_MAX_LENGTH,
  X_PICTURE_MAX_LENGTH,
  X_RATE_LIMIT_MAX_WAIT_MS,
  X_RATE_LIMIT_WAIT_MS,
  X_SEARCH_KEEP_MS,
  X_SEARCH_KEEP_QUERIES,
  X_SEARCH_MAX_ACCOUNTS,
  X_SEARCH_MAX_LENGTH,
  XDirectoryError,
  xSearchText,
} from "./x-directory";

/** Stands for TwittrAPI's key: it must never show up anywhere but the request's header. */
const KEY = "twittrapi-secret-test-key";
/** The handle a member asks for: it must never reach a log or an error. */
const HANDLE = "lena_k";
const LOOKUP_URL =
  "https://api.twittrapi.com/user/by/username/lena_k?format=simple";
/** A search's address, around what is searched for. */
const SEARCH_URL = "https://api.twittrapi.com/search?searchItem=";
const SEARCH_END = "&category=People&format=simple";
const searchUrl = (asked: string) => `${SEARCH_URL}${asked}${SEARCH_END}`;

type Call = { url: string; init: RequestInit };
type Answer = (call: Call, index: number) => Response | Promise<Response>;

/** TwittrAPI, as far as the directory asks it: every call is noted and answered by `answer`. */
function twittrapi(answer: Answer = () => info()) {
  const calls: Call[] = [];
  const state = { answer };
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return state.answer(call, calls.length - 1);
  }) as typeof fetch;
  return { impl, calls, state };
}

/** One answer after the other; a request beyond them is one too many. */
const inTurn =
  (...answers: Array<() => Response>): Answer =>
  (_call, index) => {
    if (index >= answers.length) throw new Error("One request too many");
    return answers[index]();
  };

const json = (body: unknown, status = 200, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** An account's counts, as the simple format lists them. */
const counts = (followers: unknown) => ({
  followers,
  following: 321,
  tweets: 2136,
  likes: 2972,
  media: 119,
  listed: 0,
});

/** An account in TwittrAPI's simple format, with the fields the directory doesn't read. */
const profile = (over: Record<string, unknown> = {}) => ({
  id: "1502834523",
  username: "Lena_K",
  name: "Lena K.",
  description: "Builds things.",
  location: "Berlin",
  url: "https://lena.example/",
  createdAt: "2022-03-01T10:00:00Z",
  // The picture in full size: the simple format drops X's "_normal".
  avatarUrl: "https://pbs.twimg.com/profile_images/1502834523/a1B2c3.jpg",
  bannerUrl: "https://pbs.twimg.com/profile_banners/1502834523/1700000000",
  verified: false,
  verifiedType: null,
  protected: false,
  counts: counts(1234),
  pinnedTweetIds: [],
  isAutomated: false,
  ...over,
});

/** A lookup's answer for an account. */
const info = (over: Record<string, unknown> = {}) =>
  json({ data: profile(over) });

/** A lookup's answer for a handle nobody holds. */
const nobody = () => json({ data: null });

/** What the directory makes of `profile()`. */
const LENA = {
  id: "1502834523",
  handle: "lena_k",
  name: "Lena K.",
  avatarUrl:
    "https://pbs.twimg.com/profile_images/1502834523/a1B2c3_200x200.jpg",
  followers: 1234,
};

/** An account as a search lists it: the same object as a lookup's. */
const listed = (n: number, over: Record<string, unknown> = {}) =>
  profile({
    id: String(7000 + n),
    username: `Lena_${n}`,
    name: `Lena ${n}`,
    avatarUrl: `https://pbs.twimg.com/profile_images/${7000 + n}/p.jpg`,
    counts: counts(10 * n),
    ...over,
  });

/** What the directory makes of `listed(n)`. */
const account = (n: number) => ({
  id: String(7000 + n),
  handle: `lena_${n}`,
  name: `Lena ${n}`,
  avatarUrl: `https://pbs.twimg.com/profile_images/${7000 + n}/p_200x200.jpg`,
  followers: 10 * n,
});

/** A search's answer: a page of accounts. */
const found = (users: unknown[]) =>
  json({
    data: users,
    nextCursor: null,
    previousCursor: null,
    hasNextPage: false,
  });

/** The 502 that says X's search gave an empty page at every try. */
const emptyPages = () =>
  json({ error: "X returned an empty timeline", attempts: 9 }, 502);

const tooMany = (retryAfter?: string) =>
  json(
    { error: "Rate limit exceeded. Max 30 requests per second" },
    429,
    retryAfter === undefined ? undefined : { "retry-after": retryAfter }
  );

/** A clock that only moves when a test moves it. */
function clock() {
  const state = { time: 1_762_900_000_000 };
  return { state, now: () => state.time };
}

/** A wait that takes no time, and notes how long it was asked to be. */
function waiting() {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

/**
 * A TwittrAPI that never answers. The request ends when its own time
 * limit does, with the limit's error, as the real fetch's would; one
 * without a limit ends after a second, with another error.
 */
const silent = ((_url: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    const unlimited = setTimeout(
      () => reject(new Error("The request had no time limit")),
      1_000
    );
    init?.signal?.addEventListener("abort", () => {
      clearTimeout(unlimited);
      reject(init.signal!.reason);
    });
  })) as typeof fetch;

/** An XDirectoryError's own fields, and the ones the runtime gives every error. */
const ERROR_FIELDS = [
  "reason",
  "name",
  "message",
  "stack",
  "line",
  "column",
  "sourceURL",
  "originalLine",
  "originalColumn",
];

/**
 * The error a lookup failed with: an XDirectoryError, which says its reason
 * and nothing of the request, whatever the lookup was and however it failed.
 */
async function failure(lookup: Promise<unknown>): Promise<XDirectoryError> {
  let outcome: unknown;
  try {
    outcome = { answered: await lookup };
  } catch (error) {
    outcome = error;
  }
  expect(outcome).toBeInstanceOf(XDirectoryError);
  const error = outcome as XDirectoryError;
  expect(error.name).toBe("XDirectoryError");
  expect(error.message).toBe(`The X lookup failed: ${error.reason}`);
  expect(error.cause).toBeUndefined();
  // It holds nothing else: its reason, and what every error has.
  for (const held of Object.getOwnPropertyNames(error))
    expect(ERROR_FIELDS).toContain(held);
  return error;
}

/**
 * An answer whose body is still on its way: `letGo` says whether it was
 * dropped unread, which frees its connection.
 */
function unread(status: number, headers?: Record<string, string>) {
  const state = { letGo: false };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"data":'));
    },
    cancel() {
      state.letGo = true;
    },
  });
  return { state, response: new Response(body, { status, headers }) };
}

/** What the directory wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The directory wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is fixed words and a status, and none
  // carries the key or a handle that was asked for.
  for (const line of errors) {
    expect(line).toMatch(
      /^\[x-directory\] lookup failed: (not_configured|rate_limited 429|unavailable ([0-9]{1,3}|timeout|unreachable|bad_answer))$/
    );
    expect(line).not.toContain(KEY);
    expect(line.toLowerCase()).not.toContain("lena");
  }
});

describe("the lookup of a handle", () => {
  test("one GET of the account, with the key in its header and eight seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const t = twittrapi();
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.byHandle(HANDLE)).toEqual(LENA);
      expect(t.calls).toHaveLength(1);
      const [{ url, init }] = t.calls;
      expect(url).toBe(LOOKUP_URL);
      expect(init.headers).toEqual({ "X-API-KEY": KEY });
      // A GET, never cached, and never followed anywhere else with the key.
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(init.cache).toBe("no-store");
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(Object.keys(init).sort()).toEqual([
        "cache",
        "headers",
        "redirect",
        "signal",
      ]);
      expect(X_LOOKUP_TIMEOUT_MS).toBe(8_000);
      expect(timeout.mock.calls).toEqual([[8_000]]);
      // The key is in the header and nowhere in the address.
      expect(url).not.toContain(KEY);
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("the handle is asked for as X writes it, however it was typed", async () => {
    const t = twittrapi();
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of ["@Lena_K", "  lena_k ", "LENA_K", "@lena_k\n"])
      expect(await directory.byHandle(typed)).toEqual(LENA);
    expect(t.calls.map(({ url }) => url)).toEqual(Array(4).fill(LOOKUP_URL));
  });

  test("what can't be a handle is held by nobody, and nobody is asked", async () => {
    const t = twittrapi();
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of [
      "",
      "@",
      "lena k",
      "lena.k",
      "lena-k",
      "léna",
      "a_handle_of_16ch",
      "lena_k?format=raw",
      "lena_k/tweets",
      "../search",
      "..%2Fsearch",
    ])
      expect(await directory.byHandle(typed)).toBeNull();
    expect(t.calls).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("no such account: `data: null` in an answer that succeeded and names no error", async () => {
    for (const none of [
      nobody,
      // Whatever else the answer holds beside it.
      () => json({ data: null, userExists: false }),
      () => json({ data: null, status: "ok", requestId: "a1" }),
      // An error that is none.
      () => json({ data: null, error: null, errors: [] }),
      () => json({ data: null, error: "", errors: null }),
      () => json({ data: null, error: false }),
    ]) {
      const t = twittrapi(none);
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.byHandle(HANDLE)).toBeNull();
      expect(t.calls).toHaveLength(1);
    }
    // Nothing failed: nothing is logged.
    expect(errors).toEqual([]);
  });

  test("anything else is the lookup's own failure: never 'no such account'", async () => {
    const cases: Array<[() => Response, string]> = [
      // A 404 is TwittrAPI's answer for an address it doesn't know, too.
      [() => json({ error: "Not found" }, 404), "unavailable 404"],
      [() => new Response("Not Found", { status: 404 }), "unavailable 404"],
      [() => json({ data: null }, 404), "unavailable 404"],
      // A balance that is used up, a test key past its week, a key refused.
      [
        () =>
          json(
            {
              error:
                "No balance left. Please top up to continue using the API.",
            },
            402
          ),
        "unavailable 402",
      ],
      [() => json({ error: "invalid api key" }, 401), "unavailable 401"],
      [
        () => json({ error: "This API key is deactivated." }, 403),
        "unavailable 403",
      ],
      // A handle it doesn't take: one character, where X has such handles.
      [() => json({ error: "Invalid username" }, 422), "unavailable 422"],
      // Its other format's word for nobody: this isn't the format asked for.
      [() => json({ data: {}, userExists: false }), "unavailable bad_answer"],
      [() => json({ userExists: false }), "unavailable bad_answer"],
      // X's own errors, handed on in an answer that succeeded.
      [
        () => json({ errors: [{ message: "User not found", code: 50 }] }),
        "unavailable bad_answer",
      ],
      // Nobody, beside an error: the error may be why there is nobody.
      [
        () => json({ data: null, error: "User not found" }),
        "unavailable bad_answer",
      ],
      [
        () => json({ data: null, errors: [{ message: "Timeout", code: 29 }] }),
        "unavailable bad_answer",
      ],
      [
        () => json({ data: null, errors: "Over capacity" }),
        "unavailable bad_answer",
      ],
      [
        () => json({ data: null, error: { code: 130 } }),
        "unavailable bad_answer",
      ],
      // An account that isn't one: nobody is told there is none.
      [
        () => json({ data: { unavailable: true, reason: "Suspended" } }),
        "unavailable bad_answer",
      ],
      [
        () => json({ data: profile({ id: "", username: "" }) }),
        "unavailable bad_answer",
      ],
    ];
    for (const [answer, line] of cases) {
      errors.length = 0;
      const t = twittrapi(answer);
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      const error = await failure(directory.byHandle(HANDLE));
      expect({ line, reason: error.reason }).toEqual({
        line,
        reason: "unavailable",
      });
      expect(errors).toEqual([`[x-directory] lookup failed: ${line}`]);
      expect(t.calls).toHaveLength(1);
    }
  });

  test("a name is cut at X's 50 characters, none of them in half, and holds no control characters", async () => {
    const cases: Array<[string, string]> = [
      ["x".repeat(200_000), "x".repeat(50)],
      ["x".repeat(51), "x".repeat(50)],
      ["x".repeat(50), "x".repeat(50)],
      // Characters of two units each: fifty of them, whole.
      ["\u{1F600}".repeat(60), "\u{1F600}".repeat(50)],
      [`${"x".repeat(49)}\u{1F600}\u{1F600}`, `${"x".repeat(49)}\u{1F600}`],
      ["Le\u0000na\n K.\t", "Lena K."],
      // Cut where a space would end it: no space is left at the end.
      [`${"x".repeat(49)} y`, "x".repeat(49)],
    ];
    expect(X_NAME_MAX_LENGTH).toBe(50);
    for (const [name, kept] of cases) {
      const t = twittrapi(() => info({ name }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.name).toBe(kept);
    }
    // A name of control characters alone is none: the handle stands in.
    const t = twittrapi(() => info({ name: "\u0000\u0007\n" }));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect((await directory.byHandle(HANDLE))?.name).toBe("Lena_K");
    expect(errors).toEqual([]);
  });

  test("a picture's address longer than 500 characters is left out, also where its size's name makes it so", async () => {
    const base = "https://pbs.twimg.com/profile_images/1/";
    const long = `${base}${"a".repeat(X_PICTURE_MAX_LENGTH - base.length + 1)}`;
    const fits = `${base}${"a".repeat(X_PICTURE_MAX_LENGTH - base.length)}`;
    expect(long).toHaveLength(X_PICTURE_MAX_LENGTH + 1);
    // "_200x200" is eight characters more.
    const name = "a".repeat(X_PICTURE_MAX_LENGTH - base.length - 12);
    const sized = `${base}${name}.jpg`;
    expect(sized).toHaveLength(X_PICTURE_MAX_LENGTH - 8);
    for (const [avatarUrl, kept] of [
      [long, null],
      [fits, fits],
      [sized, `${base}${name}_200x200.jpg`],
      [`${base}a${name}.jpg`, null],
    ]) {
      const t = twittrapi(() => info({ avatarUrl }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.avatarUrl).toBe(kept);
    }
  });

  test("never kept: two calls are two requests, and a handle's new holder is the answer", async () => {
    const c = clock();
    const t = twittrapi();
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      now: c.now,
    });
    expect(await directory.byHandle(HANDLE)).toEqual(LENA);
    expect(await directory.byHandle(HANDLE)).toEqual(LENA);
    expect(t.calls).toHaveLength(2);
    // The handle changes owners; the next call says so at once.
    t.state.answer = () => info({ id: "99887766", name: "Another Lena" });
    expect(await directory.byHandle(HANDLE)).toEqual({
      ...LENA,
      id: "99887766",
      name: "Another Lena",
    });
    // And it goes: the next call says that too.
    t.state.answer = nobody;
    expect(await directory.byHandle(HANDLE)).toBeNull();
    expect(await directory.byHandle(HANDLE)).toBeNull();
    // That nobody held it isn't kept either: somebody takes it, and is found.
    t.state.answer = () => info({ id: "424242" });
    expect((await directory.byHandle(HANDLE))?.id).toBe("424242");
    expect(t.calls).toHaveLength(6);
    expect(t.calls.map(({ url }) => url)).toEqual(Array(6).fill(LOOKUP_URL));
  });

  test("two lookups at the same time are two requests", async () => {
    const answers: Array<(response: Response) => void> = [];
    const t = twittrapi(
      () => new Promise<Response>((resolve) => answers.push(resolve))
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const both = [directory.byHandle(HANDLE), directory.byHandle(HANDLE)];
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.calls).toHaveLength(2);
    // Each gets its own request's answer.
    answers[0](info());
    answers[1](info({ id: "99887766" }));
    expect((await Promise.all(both)).map((found) => found?.id)).toEqual([
      LENA.id,
      "99887766",
    ]);
  });

  test("a search that found the account doesn't answer for the lookup", async () => {
    const t = twittrapi(({ url }) =>
      url.includes("/search?")
        ? found([listed(1, { id: LENA.id, username: "Lena_K" })])
        : info({ id: "99887766" })
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect((await directory.search(HANDLE))[0].id).toBe(LENA.id);
    // The lookup asks for itself, and gets the handle's holder now.
    expect((await directory.byHandle(HANDLE))?.id).toBe("99887766");
    expect((await directory.byHandle(HANDLE))?.id).toBe("99887766");
    expect(t.calls.map(({ url }) => url)).toEqual([
      searchUrl("lena_k"),
      LOOKUP_URL,
      LOOKUP_URL,
    ]);
  });

  test("an account without a name is called by its handle; without a picture or a count it has none", async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ name: undefined }, { name: "Lena_K" }],
      [{ name: null }, { name: "Lena_K" }],
      [{ name: "" }, { name: "Lena_K" }],
      [{ name: "   " }, { name: "Lena_K" }],
      [{ name: "  Lena K.  " }, { name: "Lena K." }],
      // By the handle alone, without "@" or spaces around it.
      [{ name: null, username: " @Lena_K " }, { name: "Lena_K" }],
      [{ avatarUrl: undefined }, { avatarUrl: null }],
      [{ avatarUrl: null }, { avatarUrl: null }],
      [{ avatarUrl: "" }, { avatarUrl: null }],
      [{ counts: undefined }, { followers: null }],
      [{ counts: null }, { followers: null }],
      [{ counts: {} }, { followers: null }],
      [{ counts: counts(undefined) }, { followers: null }],
      [{ counts: counts(null) }, { followers: null }],
      [{ counts: counts(0) }, { followers: 0 }],
      [{ counts: { followers: 7 } }, { followers: 7 }],
    ];
    for (const [given, expected] of cases) {
      const t = twittrapi(() => info(given));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.byHandle(HANDLE)).toEqual({
        ...LENA,
        ...expected,
      });
    }
    expect(errors).toEqual([]);
  });

  test("the 200px picture is asked for, and one that isn't https:// is none", async () => {
    const at = "https://pbs.twimg.com/profile_images/1502834523";
    const none = "https://abs.twimg.com/sticky/default_profile_images";
    const cases: Array<[string, string | null]> = [
      // The full size, as the simple format hands it out.
      [`${at}/a1B2c3.jpg`, `${at}/a1B2c3_200x200.jpg`],
      [`${at}/a1B2c3.png`, `${at}/a1B2c3_200x200.png`],
      [`${at}/a1B2c3.JPG`, `${at}/a1B2c3_200x200.JPG`],
      [`${at}/a1B2c3.jpg?v=2`, `${at}/a1B2c3_200x200.jpg?v=2`],
      // Only before the name's ending, whatever the name says before it.
      [`${at}/my.face.jpg`, `${at}/my.face_200x200.jpg`],
      // The picture of an account without one.
      [`${none}/default_profile.png`, `${none}/default_profile_200x200.png`],
      // X's small picture, should an answer hold that one.
      [`${at}/a1B2c3_normal.jpg`, `${at}/a1B2c3_200x200.jpg`],
      [`${at}/a1B2c3_NORMAL.JPG`, `${at}/a1B2c3_200x200.JPG`],
      [`${at}/a1B2c3_normal.jpg?v=2`, `${at}/a1B2c3_200x200.jpg?v=2`],
      [`${at}/my_normal.face_normal.jpg`, `${at}/my_normal.face_200x200.jpg`],
      [
        `${none}/default_profile_normal.png`,
        `${none}/default_profile_200x200.png`,
      ],
      [
        "https://pictures.example/a_normal.jpg",
        "https://pictures.example/a_200x200.jpg",
      ],
      // Another size, by its name: as it is.
      [`${at}/a1B2c3_200x200.jpg`, `${at}/a1B2c3_200x200.jpg`],
      [`${at}/a1B2c3_400x400.jpg`, `${at}/a1B2c3_400x400.jpg`],
      [`${at}/a1B2c3_bigger.jpg`, `${at}/a1B2c3_bigger.jpg`],
      [`${at}/a1B2c3_mini.png`, `${at}/a1B2c3_mini.png`],
      [
        `${at}/a1B2c3_reasonably_small.jpg`,
        `${at}/a1B2c3_reasonably_small.jpg`,
      ],
      // A name without an ending: as it is.
      [`${at}/a1B2c3`, `${at}/a1B2c3`],
      // Not in X's place for profile pictures: as it is.
      [`${at}/_normal/a1B2c3.jpg`, `${at}/_normal/a1B2c3.jpg`],
      [
        "https://pbs.twimg.com/profile_images/a1B2c3.jpg",
        "https://pbs.twimg.com/profile_images/a1B2c3.jpg",
      ],
      [
        "https://pbs.twimg.com/profile_banners/1502834523/1700000000.jpg",
        "https://pbs.twimg.com/profile_banners/1502834523/1700000000.jpg",
      ],
      [
        "https://pbs.twimg.com/media/a1B2c3.jpg",
        "https://pbs.twimg.com/media/a1B2c3.jpg",
      ],
      [
        "https://abs.twimg.com/sticky/a1B2c3.png",
        "https://abs.twimg.com/sticky/a1B2c3.png",
      ],
      [
        "https://pictures.example/profile_images/1502834523/a1B2c3.jpg",
        "https://pictures.example/profile_images/1502834523/a1B2c3.jpg",
      ],
      // Not an https:// address: no picture.
      ["http://pbs.twimg.com/profile_images/1/a.jpg", null],
      ["//pbs.twimg.com/profile_images/1/a.jpg", null],
      ["/profile_images/1/a.jpg", null],
      ["data:image/png;base64,iVBORw0KGgo=", null],
      ["javascript:alert(1)", null],
      ["ftp://pbs.twimg.com/a.jpg", null],
      ["https://", null],
      ["not an address", null],
    ];
    for (const [given, expected] of cases) {
      const t = twittrapi(() => info({ avatarUrl: given }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect({
        given,
        avatarUrl: (await directory.byHandle(HANDLE))?.avatarUrl,
      }).toEqual({ given, avatarUrl: expected });
    }
  });
});

describe("an answer that isn't an account", () => {
  /** What a directory makes of one answer to a lookup: `unavailable`, and one line. */
  async function refused(answer: () => Response | Promise<Response>) {
    errors.length = 0;
    const t = twittrapi(answer);
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const error = await failure(directory.byHandle(HANDLE));
    expect(error.reason).toBe("unavailable");
    expect(t.calls).toHaveLength(1);
    expect(errors).toHaveLength(1);
    return errors[0];
  }

  test("anything but an account with its id and its handle is unavailable, never half an account", async () => {
    const bad: unknown[] = [
      null,
      [],
      "success",
      42,
      {},
      profile(),
      { user: profile() },
      { Data: profile() },
      { data: undefined },
      { data: "lena_k" },
      { data: 7 },
      { data: true },
      { data: {} },
      { data: [profile()] },
      // A page of accounts, as a search answers.
      { data: [profile()], nextCursor: null, hasNextPage: false },
      // X's own answer, handed on: the other format.
      {
        data: {
          user: {
            result: {
              rest_id: "1502834523",
              core: { screen_name: "Lena_K", name: "Lena K." },
            },
          },
        },
      },
      // twitterapi.io's shape, the service before this one.
      {
        status: "success",
        data: { id: "1502834523", userName: "Lena_K", name: "Lena K." },
      },
      // The handle: missing, not a text, not a handle.
      { data: profile({ username: undefined }) },
      { data: profile({ username: null }) },
      { data: profile({ username: 7 }) },
      { data: profile({ username: "" }) },
      { data: profile({ username: "@" }) },
      { data: profile({ username: "lena k" }) },
      { data: profile({ username: "lena.k" }) },
      { data: profile({ username: "a_handle_of_16ch" }) },
      // What an account holds besides, in another shape than TwittrAPI's.
      { data: profile({ name: 7 }) },
      { data: profile({ name: { first: "Lena" } }) },
      { data: profile({ avatarUrl: 7 }) },
      { data: profile({ avatarUrl: ["a.jpg"] }) },
      { data: profile({ counts: 1234 }) },
      { data: profile({ counts: "1234" }) },
      { data: profile({ counts: [1234] }) },
      { data: profile({ counts: counts("1234") }) },
      { data: profile({ counts: counts(-1) }) },
      { data: profile({ counts: counts(12.5) }) },
      { data: profile({ counts: counts([1234]) }) },
    ];
    for (const body of bad)
      expect({ body, line: await refused(() => json(body)) }).toEqual({
        body,
        line: "[x-directory] lookup failed: unavailable bad_answer",
      });
    // A count too large to be a number, and what isn't JSON at all.
    for (const text of [
      '{"data":{"id":"1502834523","username":"Lena_K","counts":{"followers":1e999}}}',
      "<html>Bad gateway</html>",
      "",
    ])
      expect(await refused(() => new Response(text, { status: 200 }))).toBe(
        "[x-directory] lookup failed: unavailable bad_answer"
      );
  });

  test("an id that isn't a number as X writes one is unavailable", async () => {
    for (const id of [
      undefined,
      null,
      1502834523,
      "",
      "15028a4523",
      "x1502834523",
      " 1502834523",
      "1502834523 ",
      "1502834523\n",
      "-1502834523",
      "+1502834523",
      "1502834523.0",
      "1.5e9",
      "0",
      "01502834523",
      "１５０２８３４５２３",
      "fake_lena_k",
      // X's other id for an account, which its own answers carry too.
      "VXNlcjoxNTAyODM0NTIz",
      // More digits than a 64-bit number has.
      "184467440737095516150",
      ["1502834523"],
    ])
      expect({ id, line: await refused(() => info({ id })) }).toEqual({
        id,
        line: "[x-directory] lookup failed: unavailable bad_answer",
      });
    // The ids X does give, from its first to its longest.
    for (const id of ["12", "1502834523", "1894771276219138048"]) {
      const t = twittrapi(() => info({ id }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.id).toBe(id);
    }
  });

  test("an answer about another handle than the one asked for is unavailable", async () => {
    expect(await refused(() => info({ username: "peter_k" }))).toBe(
      "[x-directory] lookup failed: unavailable bad_answer"
    );
    // The same handle in X's own spelling is the one asked for.
    for (const username of ["LENA_K", "@Lena_K", " Lena_K "]) {
      const t = twittrapi(() => info({ username }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.handle).toBe("lena_k");
    }
  });

  test("a status that isn't a success, whatever comes with it", async () => {
    // Even a good account in the body doesn't count then.
    for (const status of [400, 401, 402, 403, 404, 405, 408, 409, 422, 500])
      expect(await refused(() => json({ data: profile() }, status))).toBe(
        `[x-directory] lookup failed: unavailable ${status}`
      );
    // Nor does the 502 that tells a search of X's empty pages: a lookup has none.
    for (const answer of [
      emptyPages,
      () => json({ data: profile(), attempts: 9 }, 502),
      () => json({ data: null }, 503),
      () => json({ data: null }, 504),
    ])
      expect(await refused(answer)).toMatch(/unavailable 50[234]$/);
  });

  test("the status is logged as a number, whatever claims to be one", async () => {
    expect(
      await refused(
        () =>
          ({
            ok: false,
            status: `lena_k ${KEY}`,
            headers: new Headers(),
          }) as unknown as Response
      )
    ).toBe("[x-directory] lookup failed: unavailable 0");
  });

  test("an answer that isn't read is let go, so its connection is free again", async () => {
    // A 429 before the second try.
    const limited = unread(429);
    const again = createXDirectory({
      apiKey: KEY,
      fetch: twittrapi(inTurn(() => limited.response, info)).impl,
      sleep: waiting().sleep,
    });
    expect(await again.byHandle(HANDLE)).toEqual(LENA);
    expect(limited.state.letGo).toBe(true);

    // A second 429, and a status that isn't a success.
    for (const status of [429, 503, 404, 402]) {
      errors.length = 0;
      const [first, second] = [unread(429), unread(status)];
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: twittrapi(
          inTurn(
            () => first.response,
            () => second.response
          )
        ).impl,
        sleep: waiting().sleep,
      });
      await directory.byHandle(HANDLE).catch(() => {});
      expect({ status, first: first.state, second: second.state }).toEqual({
        status,
        first: { letGo: true },
        second: { letGo: true },
      });
    }
  });

  test("no answer within the time limit: unavailable, as a timeout", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: silent,
        timeoutMs: 20,
      });
      const started = Date.now();
      expect((await failure(directory.byHandle(HANDLE))).reason).toBe(
        "unavailable"
      );
      expect(Date.now() - started).toBeLessThan(500);
      expect(errors).toEqual([
        "[x-directory] lookup failed: unavailable timeout",
      ]);
      expect(timeout.mock.calls).toEqual([[20]]);
    } finally {
      timeout.mockRestore();
    }
    // However the limit's error arrives: instead of an answer, or while it is read.
    expect(
      await refused(() => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      })
    ).toBe("[x-directory] lookup failed: unavailable timeout");
    expect(
      await refused(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.reject(
              new DOMException("The operation timed out.", "TimeoutError")
            ),
        } as unknown as Response)
      )
    ).toBe("[x-directory] lookup failed: unavailable timeout");
  });

  test("no connection, or no answer that is one: unavailable, as unreachable", async () => {
    for (const thrown of [
      new TypeError("fetch failed"),
      new Error("connect ECONNREFUSED"),
      // A redirect, which the request refuses to follow.
      new TypeError("redirect mode is set to error"),
      // Ended by something else than its time limit.
      new DOMException("The operation was aborted.", "AbortError"),
      "not even an error",
      null,
    ])
      expect(
        await refused(() => {
          throw thrown;
        })
      ).toBe("[x-directory] lookup failed: unavailable unreachable");
    expect(await refused(() => undefined as unknown as Response)).toBe(
      "[x-directory] lookup failed: unavailable unreachable"
    );
    // The answer began, and its connection broke before the end.
    expect(
      await refused(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new TypeError("terminated")),
        } as unknown as Response)
      )
    ).toBe("[x-directory] lookup failed: unavailable unreachable");
  });
});

describe("after a 429", () => {
  test("the request is made once more, after a second", async () => {
    expect(X_RATE_LIMIT_WAIT_MS).toBe(1_000);
    const w = waiting();
    const t = twittrapi(inTurn(tooMany, info));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    expect(await directory.byHandle(HANDLE)).toEqual(LENA);
    expect(w.waits).toEqual([1_000]);
    // The same request, with its own time limit.
    expect(t.calls.map(({ url }) => url)).toEqual([LOOKUP_URL, LOOKUP_URL]);
    expect(t.calls[1].init.headers).toEqual({ "X-API-KEY": KEY });
    expect(t.calls[1].init.signal).toBeInstanceOf(AbortSignal);
    expect(t.calls[1].init.signal).not.toBe(t.calls[0].init.signal);
    // It worked in the end: nothing failed.
    expect(errors).toEqual([]);
  });

  test("the wait is the one the answer asks for, if it is a time, and 3 seconds at the most", async () => {
    expect(X_RATE_LIMIT_MAX_WAIT_MS).toBe(3_000);
    const cases: Array<[string | undefined, number]> = [
      ["1", 1_000],
      ["2", 2_000],
      ["0.5", 500],
      ["0.0004", 1],
      ["3", 3_000],
      ["4", 3_000],
      ["30", 3_000],
      ["86400", 3_000],
      // No time, as TwittrAPI's 429 has none, or none that makes sense: a second.
      [undefined, 1_000],
      ["", 1_000],
      ["0", 1_000],
      ["-3", 1_000],
      ["soon", 1_000],
      ["Infinity", 1_000],
      ["NaN", 1_000],
      ["Wed, 11 Nov 2026 21:30:00 GMT", 1_000],
    ];
    for (const [retryAfter, expected] of cases) {
      const w = waiting();
      const t = twittrapi(inTurn(() => tooMany(retryAfter), info));
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: t.impl,
        sleep: w.sleep,
      });
      expect(await directory.byHandle(HANDLE)).toEqual(LENA);
      expect({ retryAfter, waits: w.waits }).toEqual({
        retryAfter,
        waits: [expected],
      });
    }
  });

  test("nothing is asked again before the wait is over", async () => {
    const wait = Promise.withResolvers<void>();
    const waits: number[] = [];
    const t = twittrapi(inTurn(tooMany, info));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: (ms) => {
        waits.push(ms);
        return wait.promise;
      },
    });
    const lookup = directory.byHandle(HANDLE);
    // If it fails, it fails this test below, not some other one later.
    lookup.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(waits).toEqual([1_000]);
    expect(t.calls).toHaveLength(1);
    wait.resolve();
    expect(await lookup).toEqual(LENA);
    expect(t.calls).toHaveLength(2);
  });

  test("without a wait of its own the directory waits by the clock", async () => {
    const t = twittrapi(inTurn(() => tooMany("0.05"), info));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const started = Date.now();
    expect(await directory.byHandle(HANDLE)).toEqual(LENA);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(45);
    expect(waited).toBeLessThan(1_000);
    expect(t.calls).toHaveLength(2);
  });

  test("a second 429 is rate_limited: two requests, one wait, and no third", async () => {
    const w = waiting();
    const t = twittrapi(inTurn(tooMany, tooMany));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    const error = await failure(directory.byHandle(HANDLE));
    expect(error.reason).toBe("rate_limited");
    expect(t.calls).toHaveLength(2);
    expect(w.waits).toEqual([1_000]);
    expect(errors).toEqual(["[x-directory] lookup failed: rate_limited 429"]);
  });

  test("the second answer counts as any answer does", async () => {
    const outcomes: Array<[() => Response, unknown]> = [
      [nobody, null],
      [() => json({}, 503), "[x-directory] lookup failed: unavailable 503"],
      [
        () => json({ error: "Not found" }, 404),
        "[x-directory] lookup failed: unavailable 404",
      ],
      [
        () => json({ data: {} }),
        "[x-directory] lookup failed: unavailable bad_answer",
      ],
    ];
    for (const [second, expected] of outcomes) {
      errors.length = 0;
      const w = waiting();
      const t = twittrapi(inTurn(tooMany, second));
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: t.impl,
        sleep: w.sleep,
      });
      if (expected === null) {
        expect(await directory.byHandle(HANDLE)).toBeNull();
        expect(errors).toEqual([]);
      } else {
        expect((await failure(directory.byHandle(HANDLE))).reason).toBe(
          "unavailable"
        );
        expect(errors).toEqual([expected as string]);
      }
      expect(t.calls).toHaveLength(2);
      expect(w.waits).toHaveLength(1);
    }
  });

  test("only a 429 is tried again", async () => {
    for (const status of [400, 401, 402, 404, 408, 409, 422, 500, 502, 503]) {
      const w = waiting();
      const t = twittrapi(() => json({}, status));
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: t.impl,
        sleep: w.sleep,
      });
      await directory.byHandle(HANDLE).catch(() => {});
      await directory.search("lena").catch(() => {});
      expect(t.calls).toHaveLength(2);
      expect(w.waits).toEqual([]);
    }
  });

  test("a search is tried again the same way", async () => {
    const w = waiting();
    const t = twittrapi(
      inTurn(
        () => tooMany("2"),
        () => found([listed(1)])
      )
    );
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(w.waits).toEqual([2_000]);
    expect(t.calls.map(({ url }) => url)).toEqual(
      Array(2).fill(searchUrl("lena"))
    );

    errors.length = 0;
    const twice = twittrapi(inTurn(tooMany, tooMany));
    const limited = createXDirectory({
      apiKey: KEY,
      fetch: twice.impl,
      sleep: w.sleep,
    });
    expect((await failure(limited.search("lena"))).reason).toBe("rate_limited");
    expect(errors).toEqual(["[x-directory] lookup failed: rate_limited 429"]);
  });
});

describe("without a key", () => {
  test("every call is not_configured, and nobody is asked", async () => {
    const t = twittrapi();
    const directory = createXDirectory({ apiKey: "", fetch: t.impl });
    for (const lookup of [
      () => directory.byHandle(HANDLE),
      () => directory.search("lena"),
      // Also where a directory with a key would have nothing to ask.
      () => directory.byHandle("not a handle"),
      () => directory.search("l"),
    ]) {
      errors.length = 0;
      const error = await failure(lookup());
      expect(error.reason).toBe("not_configured");
      expect(errors).toEqual(["[x-directory] lookup failed: not_configured"]);
    }
    expect(t.calls).toHaveLength(0);
  });
});

describe("a search", () => {
  test("one GET of the people that match, in the simple format, with the key in its header", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const t = twittrapi(() => found([listed(1), listed(2)]));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.search("lena")).toEqual([account(1), account(2)]);
      expect(t.calls).toHaveLength(1);
      const [{ url, init }] = t.calls;
      expect(url).toBe(
        "https://api.twittrapi.com/search?searchItem=lena&category=People&format=simple"
      );
      expect(url).toBe(searchUrl("lena"));
      expect(init.headers).toEqual({ "X-API-KEY": KEY });
      expect(init.method).toBeUndefined();
      expect(init.body).toBeUndefined();
      expect(init.cache).toBe("no-store");
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(Object.keys(init).sort()).toEqual([
        "cache",
        "headers",
        "redirect",
        "signal",
      ]);
      expect(timeout.mock.calls).toEqual([[8_000]]);
      expect(url).not.toContain(KEY);
      expect(errors).toEqual([]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("what was typed is asked for without its '@', its spaces single, lowercase, and as one parameter", async () => {
    const cases: Array<[string, string]> = [
      ["@Lena", "lena"],
      ["  Lena   K ", "lena+k"],
      ["@ lena", "lena"],
      ["LENA\tK\n", "lena+k"],
      ["léna", "l%C3%A9na"],
      ["Anne-Marie O'Neil", "anne-marie+o%27neil"],
      ["AT&T", "at%26t"],
      // Nothing typed becomes a parameter of its own, or another address.
      ["lena&category=Top", "lena%26category+top"],
      [
        "lena&format=raw&searchItem=other",
        "lena%26format+raw%26searchitem+other",
      ],
      ["lena#k?", "lena+k"],
      ["le/../na", "le+..+na"],
      // Nor a command of X's search.
      ["from:lena", "from+lena"],
      ['"lena k', "lena+k"],
      ["(lena OR k", "lena+or+k"],
      ["[lena]", "lena"],
      ["lena -k", "lena+k"],
      ["#lena $k", "lena+k"],
    ];
    for (const [typed, asked] of cases) {
      const t = twittrapi(() => found([]));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.search(typed)).toEqual([]);
      expect({ typed, urls: t.calls.map(({ url }) => url) }).toEqual({
        typed,
        urls: [searchUrl(asked)],
      });
    }
  });

  test("fewer than 2 characters, or more than X's longest name, answer nothing without asking", async () => {
    expect(X_SEARCH_MAX_LENGTH).toBe(50);
    const t = twittrapi(() => found([listed(1)]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of [
      "",
      " ",
      "l",
      "@l",
      " l ",
      "@",
      "@@",
      // Signs alone are nothing to search for.
      "#",
      "--",
      '":"',
      "l -",
      "\u{1F600}\u{1F600}",
      "l".repeat(51),
      `@${"l".repeat(51)}`,
    ])
      expect({ typed, found: await directory.search(typed) }).toEqual({
        typed,
        found: [],
      });
    expect(t.calls).toHaveLength(0);
    // Two characters, and fifty, are asked about.
    for (const typed of ["le", "@le", "l.", "l".repeat(50)])
      expect(await directory.search(typed)).toEqual([account(1)]);
    expect(t.calls).toHaveLength(3);
    expect(errors).toEqual([]);
  });

  test("an account's fields: its handle as X writes it, and what may be missing", async () => {
    const t = twittrapi(() =>
      found([
        listed(1),
        listed(2, { username: " @Lena_Two " }),
        listed(3, { name: "" }),
        listed(4, { name: null, counts: null }),
        listed(5, { name: "  ", avatarUrl: null }),
        listed(6, {
          name: undefined,
          counts: undefined,
          avatarUrl: "http://pbs.twimg.com/profile_images/7006/p.jpg",
        }),
        listed(7, { counts: {} }),
        listed(8, { counts: counts(null), avatarUrl: "" }),
      ])
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("lena")).toEqual([
      account(1),
      { ...account(2), handle: "lena_two" },
      { ...account(3), name: "Lena_3" },
      { ...account(4), name: "Lena_4", followers: null },
      { ...account(5), name: "Lena_5", avatarUrl: null },
      { ...account(6), name: "Lena_6", followers: null, avatarUrl: null },
      { ...account(7), followers: null },
      { ...account(8), followers: null, avatarUrl: null },
    ]);
  });

  test("at most 8 accounts, in TwittrAPI's order", async () => {
    expect(X_SEARCH_MAX_ACCOUNTS).toBe(8);
    const t = twittrapi(() =>
      found(Array.from({ length: 20 }, (_, i) => listed(i + 1)))
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("lena")).toEqual(
      Array.from({ length: 8 }, (_, i) => account(i + 1))
    );
    // Exactly 8 are all there.
    const eight = twittrapi(() =>
      found(Array.from({ length: 8 }, (_, i) => listed(i + 1)))
    );
    expect(
      await createXDirectory({ apiKey: KEY, fetch: eight.impl }).search("lena")
    ).toHaveLength(8);
  });

  test("none twice, by id or by handle; one whose handle is none is left out", async () => {
    const t = twittrapi(() =>
      found([
        listed(1),
        listed(1),
        // The same account under a handle it had before.
        listed(1, { username: "Lena_Before" }),
        // Another id that claims a handle already there.
        listed(2, { username: "LENA_1" }),
        listed(3, { username: null }),
        listed(4, { username: "" }),
        listed(5, { username: "not a handle" }),
        listed(6, { username: "a_handle_of_16ch" }),
        listed(7, { username: undefined }),
        // A handle of digits alone is one, and not taken for an id.
        listed(8, { username: "7001" }),
        listed(9),
        listed(10),
        listed(11),
        listed(12),
        listed(13),
        listed(14),
        listed(15),
        listed(16),
      ])
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    // Those left out don't count towards the 8.
    expect(await directory.search("lena")).toEqual([
      account(1),
      { ...account(8), handle: "7001" },
      account(9),
      account(10),
      account(11),
      account(12),
      account(13),
      account(14),
    ]);
    expect(errors).toEqual([]);
  });

  test("an answer that isn't a list of accounts is unavailable", async () => {
    const bad: unknown[] = [
      null,
      [],
      [listed(1)],
      {},
      { error: "Something went wrong" },
      { data: null },
      { data: {} },
      { data: "lena" },
      { data: listed(1) },
      // twitterapi.io's shape, the service before this one.
      { users: [listed(1)] },
      // The other format: X's own answer, handed on.
      { category: "People", entries: [{ type: "TimelineAddEntries" }] },
      { data: [null] },
      { data: ["lena_1"] },
      { data: [[listed(1)]] },
      // Nobody, beside an error: the error may be why there is nobody.
      { data: [], error: "X did not answer" },
      { data: [], errors: [{ message: "Timeout", code: 29 }] },
      // An account without an id that is one makes the whole answer none.
      { data: [listed(1), listed(2, { id: undefined })] },
      { data: [listed(1), listed(2, { id: 7002 })] },
      { data: [listed(1), listed(2, { id: "" })] },
      { data: [listed(1), listed(2, { id: "07002" })] },
      { data: [listed(1), listed(2, { id: "fake_lena" })] },
      { data: [listed(1), { id: "7002", unavailable: true, username: 7 }] },
      // And so does one in another shape than TwittrAPI's.
      { data: [listed(1), listed(2, { username: 7 })] },
      { data: [listed(1), listed(2, { username: ["lena"] })] },
      { data: [listed(1), listed(2, { name: 7 })] },
      { data: [listed(1), listed(2, { counts: 20 })] },
      { data: [listed(1), listed(2, { counts: counts("20") })] },
      { data: [listed(1), listed(2, { counts: counts(-20) })] },
      { data: [listed(1), listed(2, { avatarUrl: 7 })] },
    ];
    for (const body of bad) {
      errors.length = 0;
      const t = twittrapi(() => json(body));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      const error = await failure(directory.search("lena"));
      expect({ body, reason: error.reason, errors }).toEqual({
        body,
        reason: "unavailable",
        errors: ["[x-directory] lookup failed: unavailable bad_answer"],
      });
    }
    // What isn't JSON, and a status that isn't a success: a balance used up,
    // a search before the first top-up, a text it refuses.
    for (const [answer, line] of [
      [() => new Response("<html>"), "unavailable bad_answer"],
      [() => json({ data: [] }, 404), "unavailable 404"],
      [() => json({ error: "No balance left." }, 402), "unavailable 402"],
      [() => json({ error: "Unsupported operator" }, 422), "unavailable 422"],
      [() => json({ data: [listed(1)] }, 500), "unavailable 500"],
    ] as Array<[() => Response, string]>) {
      errors.length = 0;
      const t = twittrapi(answer);
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await failure(directory.search("lena"))).reason).toBe(
        "unavailable"
      );
      expect(errors).toEqual([`[x-directory] lookup failed: ${line}`]);
    }
  });

  test("X's search with an empty page at every try found nobody, and that is kept", async () => {
    const t = twittrapi(emptyPages);
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("nobody here")).toEqual([]);
    expect(await directory.search("nobody here")).toEqual([]);
    expect(t.calls).toHaveLength(1);
    // However many tries it counts, and after a 429 as well.
    const w = waiting();
    const later = twittrapi(
      inTurn(tooMany, () => json({ error: "Empty", attempts: 1 }, 502))
    );
    expect(
      await createXDirectory({
        apiKey: KEY,
        fetch: later.impl,
        sleep: w.sleep,
      }).search("nobody here")
    ).toEqual([]);
    // Nothing failed: nothing is logged.
    expect(errors).toEqual([]);
  });

  test("any other 502 is unavailable, and not kept", async () => {
    for (const answer of [
      () => json({ error: "Bad gateway" }, 502),
      () => json({}, 502),
      () => json(null, 502),
      () => json([{ attempts: 9 }], 502),
      // A count of tries that is none.
      () => json({ error: "Empty", attempts: "9" }, 502),
      () => json({ error: "Empty", attempts: 0 }, 502),
      () => json({ error: "Empty", attempts: 1.5 }, 502),
      () => json({ error: "Empty", attempts: null }, 502),
      () => new Response("<html>Bad gateway</html>", { status: 502 }),
      () => new Response("", { status: 502 }),
      // A body that can't be read at all.
      () =>
        ({
          ok: false,
          status: 502,
          headers: new Headers(),
          json: () => Promise.reject(new TypeError("terminated")),
        }) as unknown as Response,
      () =>
        ({
          ok: false,
          status: 502,
          headers: new Headers(),
        }) as unknown as Response,
    ]) {
      errors.length = 0;
      const t = twittrapi(answer);
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await failure(directory.search("lena"))).reason).toBe(
        "unavailable"
      );
      expect(errors).toEqual(["[x-directory] lookup failed: unavailable 502"]);
      // The next one asks again.
      t.state.answer = () => found([listed(1)]);
      expect(await directory.search("lena")).toEqual([account(1)]);
      expect(t.calls).toHaveLength(2);
    }
    // Empty pages under another status say nothing.
    for (const status of [500, 503, 504]) {
      errors.length = 0;
      const t = twittrapi(() => json({ error: "Empty", attempts: 9 }, status));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      await failure(directory.search("lena"));
      expect(errors).toEqual([
        `[x-directory] lookup failed: unavailable ${status}`,
      ]);
    }
  });

  test("an answer is kept for 15 minutes, and asked for again after", async () => {
    expect(X_SEARCH_KEEP_MS).toBe(900_000);
    const c = clock();
    const t = twittrapi(() => found([listed(1)]));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      now: c.now,
    });
    const started = c.state.time;
    expect(await directory.search("lena")).toEqual([account(1)]);
    // TwittrAPI would answer differently now; nobody asks it.
    t.state.answer = () => found([listed(2)]);
    for (const later of [0, 1, 60_000, 899_999]) {
      c.state.time = started + later;
      expect(await directory.search("lena")).toEqual([account(1)]);
    }
    expect(t.calls).toHaveLength(1);

    c.state.time = started + 900_000;
    expect(await directory.search("lena")).toEqual([account(2)]);
    expect(t.calls).toHaveLength(2);
    // The new answer's 15 minutes count from its own request.
    c.state.time = started + 900_000 + 899_999;
    expect(await directory.search("lena")).toEqual([account(2)]);
    expect(t.calls).toHaveLength(2);
    c.state.time += 1;
    await directory.search("lena");
    expect(t.calls).toHaveLength(3);
  });

  test("an answer's age counts from when it was asked for, not from when it came", async () => {
    const c = clock();
    const t = twittrapi(() => {
      // The answer takes four seconds to come.
      c.state.time += 4_000;
      return found([listed(1)]);
    });
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      now: c.now,
    });
    const started = c.state.time;
    await directory.search("lena");
    c.state.time = started + 899_999;
    await directory.search("lena");
    expect(t.calls).toHaveLength(1);
    c.state.time = started + 900_000;
    await directory.search("lena");
    expect(t.calls).toHaveLength(2);
  });

  test("what is typed in other capitals, with '@', more spaces or signs between is the same query", async () => {
    const t = twittrapi(() => found([listed(1)]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of [
      "lena k",
      "@Lena K",
      " LENA   k ",
      "lena\tk",
      '"lena k"',
      "lena: k",
    ])
      expect(await directory.search(typed)).toEqual([account(1)]);
    expect(t.calls).toHaveLength(1);
    // Another text is another query.
    await directory.search("lenak");
    await directory.search("lena");
    expect(t.calls.map(({ url }) => url)).toEqual([
      searchUrl("lena+k"),
      searchUrl("lenak"),
      searchUrl("lena"),
    ]);
  });

  test("a search that found nobody is kept as well", async () => {
    const t = twittrapi(() => found([]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("nobody here")).toEqual([]);
    expect(await directory.search("nobody here")).toEqual([]);
    expect(t.calls).toHaveLength(1);
    // An error that is none changes nothing of it.
    const quiet = twittrapi(() => json({ data: [], error: null, errors: [] }));
    expect(
      await createXDirectory({ apiKey: KEY, fetch: quiet.impl }).search("lena")
    ).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("accounts beside an error are accounts all the same", async () => {
    // The lookup's own, too: its id and its handle say whose it is.
    const t = twittrapi(({ url }) =>
      url.includes("/search?")
        ? json({ data: [listed(1)], errors: [{ message: "Partial" }] })
        : json({ data: profile(), errors: [{ message: "Partial" }] })
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(await directory.byHandle(HANDLE)).toEqual(LENA);
    expect(errors).toEqual([]);
  });

  test("a failed search is not kept: the next one asks again", async () => {
    const w = waiting();
    const t = twittrapi(
      inTurn(
        () => json({}, 503),
        () => json({ data: "?" }),
        tooMany,
        tooMany,
        () => found([listed(1)])
      )
    );
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    expect((await failure(directory.search("lena"))).reason).toBe(
      "unavailable"
    );
    expect((await failure(directory.search("lena"))).reason).toBe(
      "unavailable"
    );
    expect((await failure(directory.search("lena"))).reason).toBe(
      "rate_limited"
    );
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(t.calls).toHaveLength(5);
  });

  test("a failed search doesn't take away an answer of another query", async () => {
    const t = twittrapi(({ url }) =>
      url === searchUrl("lena") ? found([listed(1)]) : json({}, 500)
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    await directory.search("lena");
    await failure(directory.search("peter"));
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(t.calls).toHaveLength(2);
  });

  test("those who ask for the same at the same time share one request", async () => {
    let answer!: (response: Response) => void;
    const t = twittrapi(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const asked = [
      directory.search("lena"),
      directory.search("@Lena"),
      directory.search("lena "),
    ];
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(t.calls).toHaveLength(1);
    answer(found([listed(1)]));
    const answers = await Promise.all(asked);
    expect(answers).toEqual(Array(3).fill([account(1)]));
    expect(t.calls).toHaveLength(1);
    // Each has an answer of their own.
    expect(answers[0]).not.toBe(answers[1]);
    expect(answers[0][0]).not.toBe(answers[1][0]);
  });

  test("those who share a request that fails all get its failure, and the next one asks again", async () => {
    let answer!: (response: Response) => void;
    const t = twittrapi(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        })
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const asked = [directory.search("lena"), directory.search("lena")].map(
      failure
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    answer(json({}, 502));
    expect((await Promise.all(asked)).map(({ reason }) => reason)).toEqual([
      "unavailable",
      "unavailable",
    ]);
    // One request failed: one line.
    expect(errors).toEqual(["[x-directory] lookup failed: unavailable 502"]);
    t.state.answer = () => found([listed(1)]);
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(t.calls).toHaveLength(2);
  });

  test("what a caller does to an answer changes nothing that is kept", async () => {
    const t = twittrapi(() => found([listed(1), listed(2)]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const first = await directory.search("lena");
    first[0].id = "666";
    first[0].handle = "someone_else";
    first.pop();
    first.push({ ...account(3) });
    const second = await directory.search("lena");
    expect(second).toEqual([account(1), account(2)]);
    second.length = 0;
    expect(await directory.search("lena")).toEqual([account(1), account(2)]);
    expect(t.calls).toHaveLength(1);
    // Nor does an answer that found nobody hand out what is kept of it.
    const none = twittrapi(emptyPages);
    const empty = createXDirectory({ apiKey: KEY, fetch: none.impl });
    (await empty.search("lena")).push({ ...account(3) });
    expect(await empty.search("lena")).toEqual([]);
    expect(await empty.search("peter")).toEqual([]);
    expect(none.calls).toHaveLength(2);
  });

  test("at most 500 queries are kept: the oldest goes first", async () => {
    expect(X_SEARCH_KEEP_QUERIES).toBe(500);
    const t = twittrapi(() => found([listed(1)]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const query = (n: number) => `query ${n}`;
    for (let n = 0; n < 500; n++) await directory.search(query(n));
    expect(t.calls).toHaveLength(500);
    // All 500 are kept.
    for (let n = 0; n < 500; n++) await directory.search(query(n));
    expect(t.calls).toHaveLength(500);

    // One more, and the oldest is gone; the others are still there.
    await directory.search(query(500));
    expect(t.calls).toHaveLength(501);
    for (let n = 1; n <= 500; n++) await directory.search(query(n));
    expect(t.calls).toHaveLength(501);
    await directory.search(query(0));
    expect(t.calls).toHaveLength(502);
    // Which pushed out the next oldest, and only that one.
    for (let n = 2; n <= 500; n++) await directory.search(query(n));
    await directory.search(query(0));
    expect(t.calls).toHaveLength(502);
    await directory.search(query(1));
    expect(t.calls).toHaveLength(503);
  });

  test("a query asked again after its 15 minutes is the newest, not the oldest", async () => {
    const c = clock();
    const t = twittrapi(() => found([listed(1)]));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      now: c.now,
    });
    const query = (n: number) => `query ${n}`;
    await directory.search(query(0));
    c.state.time += 600_000;
    await directory.search(query(1));
    // The first one's time is up: it is asked for again, and kept anew.
    c.state.time += 300_000;
    await directory.search(query(0));
    expect(t.calls).toHaveLength(3);
    // With 500 kept, the next new query pushes out the oldest, which is
    // now the second one, not the first.
    for (let n = 2; n < 500; n++) await directory.search(query(n));
    await directory.search(query(500));
    expect(t.calls).toHaveLength(502);
    await directory.search(query(0));
    expect(t.calls).toHaveLength(502);
    await directory.search(query(1));
    expect(t.calls).toHaveLength(503);
  });

  test("a clock that was set back doesn't keep an old answer alive", async () => {
    const c = clock();
    const t = twittrapi(() => found([listed(1)]));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      now: c.now,
    });
    await directory.search("lena");
    c.state.time -= 3_600_000;
    await directory.search("lena");
    expect(t.calls).toHaveLength(2);
    // From the new time on it is kept as usual.
    c.state.time += 899_999;
    await directory.search("lena");
    expect(t.calls).toHaveLength(2);
  });

  test("each directory keeps its own answers", async () => {
    const t = twittrapi(() => found([listed(1)]));
    await createXDirectory({ apiKey: KEY, fetch: t.impl }).search("lena");
    await createXDirectory({ apiKey: KEY, fetch: t.impl }).search("lena");
    expect(t.calls).toHaveLength(2);
  });
});

describe("a handle as X writes it", () => {
  test("without '@' and spaces around it, lowercase; null for what is none", () => {
    const cases: Array<[string, string | null]> = [
      ["lena", "lena"],
      ["@Lena", "lena"],
      [" lena ", "lena"],
      ["  @LENA_K\n", "lena_k"],
      ["Lena_K_99", "lena_k_99"],
      ["a", "a"],
      ["_", "_"],
      ["7001", "7001"],
      ["a_handle_of_15c", "a_handle_of_15c"],
      ["@a_handle_of_15c", "a_handle_of_15c"],
      // 16 characters are one too many, with or without the "@".
      ["a_handle_of_16ch", null],
      ["@a_handle_of_16ch", null],
      ["", null],
      ["   ", null],
      ["@", null],
      ["@@lena", null],
      ["lena@", null],
      ["@ lena", null],
      ["lena k", null],
      ["lena.k", null],
      ["lena-k", null],
      ["léna", null],
      ["ｌｅｎａ", null],
      // A space nobody sees.
      ["lena\u200b", null],
      ["lena/k", null],
      ["https://x.com/lena", null],
    ];
    for (const [typed, handle] of cases)
      expect({ typed, handle: normalizeXHandle(typed) }).toEqual({
        typed,
        handle,
      });
    // What isn't a text at all is no handle either.
    for (const other of [undefined, null, 7, {}, ["lena"]])
      expect(normalizeXHandle(other as unknown as string)).toBeNull();
  });

  test("what is searched for: without '@', spaces single, lowercase; null under 2 or over 50 characters", () => {
    const cases: Array<[string, string | null]> = [
      ["Lena", "lena"],
      ["@Lena", "lena"],
      ["  Lena   K.  ", "lena k."],
      ["@ lena", "lena"],
      ["le", "le"],
      ["l".repeat(50), "l".repeat(50)],
      ["", null],
      ["l", null],
      ["@l", null],
      ["l".repeat(51), null],
    ];
    for (const [typed, text] of cases)
      expect({ typed, text: xSearchText(typed) }).toEqual({ typed, text });
    for (const other of [undefined, null, 7, {}, ["lena"]])
      expect(xSearchText(other as unknown as string)).toBeNull();
  });

  test("what is searched for is what names and handles are written with, never a command of X's search", () => {
    const cases: Array<[string, string | null]> = [
      // Names and handles, in any language.
      ["lena_k", "lena_k"],
      ["Anne-Marie O'Neil", "anne-marie o'neil"],
      ["O’Neil", "o’neil"],
      ["AT&T", "at&t"],
      ["Léna Müller", "léna müller"],
      ["レナ 99", "レナ 99"],
      ["لينا", "لينا"],
      ["e\u0301a", "e\u0301a"],
      ["lena.k", "lena.k"],
      // X's search would read these as commands.
      ["from:lena", "from lena"],
      ["lena filter:verified", "lena filter verified"],
      ['"lena k"', "lena k"],
      ['"lena', "lena"],
      ["(lena OR k)", "lena or k"],
      ["(lena", "lena"],
      ["[lena]", "lena"],
      ["#lena $k", "lena k"],
      ["-lena", "lena"],
      ["lena -k", "lena k"],
      ["lena --k", "lena k"],
      ["lena @k", "lena k"],
      ["lena@k.example", "lena k.example"],
      // What no name is written with.
      ["lena/k?x=1", "lena k x 1"],
      ["lena+k", "lena k"],
      ["lena*", "lena"],
      ["lena, k; l!", "lena k l"],
      ["lena\u0000k", "lena k"],
      ["lena\u200bk", "lena k"],
      ["lena \u{1F600} k", "lena k"],
      // Too little is left to ask about.
      ["--", null],
      ["#", null],
      ['":"', null],
      ["l -", null],
      ["- l", null],
      ["(l)", null],
      ["\u{1F600}\u{1F600}", null],
      // The length that counts is that of what is asked for.
      [`${"l".repeat(50)}!!`, "l".repeat(50)],
      [`"${"l".repeat(51)}"`, null],
    ];
    for (const [typed, text] of cases)
      expect({ typed, text: xSearchText(typed) }).toEqual({ typed, text });
    // Whatever is typed: no sign of X's search is left in what is asked for.
    for (const [typed] of cases)
      expect(xSearchText(typed) ?? "").not.toMatch(
        /[:"()[\]#$@*?!/\\+=<>|~^,;]|(^| )-/
      );
  });
});

describe("the key and the handle", () => {
  test("never appear in a log line or in the error a lookup fails with", async () => {
    // Everything that could repeat them: what the network throws, and what
    // TwittrAPI answers.
    const says = `${LOOKUP_URL} with X-API-KEY ${KEY}`;
    const leaks: Array<() => Response | Promise<Response>> = [
      () => {
        throw new TypeError(`fetch failed: ${says}`);
      },
      () => Promise.reject(new Error(`request to ${says} failed`)),
      () => {
        throw new DOMException(`timed out: ${says}`, "TimeoutError");
      },
      () => {
        throw says;
      },
      () => json({ error: `invalid api key: ${says}` }, 401),
      () => json({ error: says, errorInfo: { key: KEY } }, 500),
      () => json({ error: says }, 502),
      () => new Response(`<html>${says}</html>`, { status: 200 }),
      () => new Response(`<html>${says}</html>`, { status: 502 }),
      () => json({ error: says, data: { key: KEY, username: HANDLE } }),
      () => tooMany(),
      () =>
        ({
          ok: false,
          status: says,
          statusText: says,
          headers: new Headers(),
        }) as unknown as Response,
    ];
    const failures: XDirectoryError[] = [];
    for (const leak of leaks) {
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: twittrapi(leak).impl,
        sleep: waiting().sleep,
      });
      failures.push(await failure(directory.byHandle(HANDLE)));
      failures.push(await failure(directory.search(HANDLE)));
    }
    expect(failures).toHaveLength(leaks.length * 2);
    expect(errors).toHaveLength(leaks.length * 2);
    for (const error of failures) {
      // The reason, and a message that says the same and no more.
      expect(["unavailable", "rate_limited"]).toContain(error.reason);
      expect(error.name).toBe("XDirectoryError");
      expect(error.message).toBe(`The X lookup failed: ${error.reason}`);
      expect(error.cause).toBeUndefined();
      const all = [
        String(error),
        error.stack ?? "",
        JSON.stringify(error),
        JSON.stringify(Object.getOwnPropertyDescriptors(error)),
      ].join("\n");
      expect(all).not.toContain(KEY);
      expect(all).not.toContain(HANDLE);
      expect(all).not.toContain("api.twittrapi.com");
    }
    const logged = errors.join("\n");
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain(HANDLE);
    expect(logged).not.toContain("twittrapi");
  });

  test("a good answer that repeats the key gives exactly an account", async () => {
    const t = twittrapi(() =>
      json({
        apiKey: KEY,
        data: { ...profile(), key: KEY, token: KEY },
      })
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    const lena = await directory.byHandle(HANDLE);
    expect(lena).toEqual(LENA);
    expect(Object.keys(lena!).sort()).toEqual([
      "avatarUrl",
      "followers",
      "handle",
      "id",
      "name",
    ]);
    const searched = twittrapi(() =>
      found([{ ...listed(1), key: KEY, email: "lena@member.example" }])
    );
    const [first] = await createXDirectory({
      apiKey: KEY,
      fetch: searched.impl,
    }).search("lena");
    expect(first).toEqual(account(1));
    expect(Object.keys(first).sort()).toEqual([
      "avatarUrl",
      "followers",
      "handle",
      "id",
      "name",
    ]);
  });

  test("a key that can't be a header value is not repeated either", async () => {
    // The real fetch refuses such a header and says why.
    const directory = createXDirectory({
      apiKey: `${KEY}\nx-injected: 1`,
      fetch: (async (_url, init) => {
        new Headers(init?.headers);
        return info();
      }) as typeof fetch,
    });
    expect((await failure(directory.byHandle(HANDLE))).reason).toBe(
      "unavailable"
    );
    expect(errors).toEqual([
      "[x-directory] lookup failed: unavailable unreachable",
    ]);
  });

  test("the error says its reason and nothing else", () => {
    for (const reason of [
      "rate_limited",
      "unavailable",
      "not_configured",
    ] as const) {
      const error = new XDirectoryError(reason);
      expect(error).toBeInstanceOf(Error);
      expect(error.reason).toBe(reason);
      expect(error.name).toBe("XDirectoryError");
      expect(error.message).toBe(`The X lookup failed: ${reason}`);
    }
  });
});
