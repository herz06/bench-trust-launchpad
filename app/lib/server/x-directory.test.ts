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

/** Stands for twitterapi.io's key: it must never show up anywhere but the request's header. */
const KEY = "twitterapi-secret-test-key";
/** The handle a member asks for: it must never reach a log or an error. */
const HANDLE = "lena_k";
const INFO_URL = "https://api.twitterapi.io/twitter/user/info?userName=lena_k";

type Call = { url: string; init: RequestInit };
type Answer = (call: Call, index: number) => Response | Promise<Response>;

/** twitterapi.io, as far as the directory asks it: every call is noted and answered by `answer`. */
function twitterapi(answer: Answer = () => info()) {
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

/** An account as `info` describes it, with fields the directory doesn't read. */
const profile = (over: Record<string, unknown> = {}) => ({
  type: "user",
  id: "1502834523",
  userName: "Lena_K",
  name: "Lena K.",
  url: "https://x.com/Lena_K",
  isBlueVerified: false,
  profilePicture:
    "https://pbs.twimg.com/profile_images/1502834523/a1B2c3_normal.jpg",
  description: "Builds things.",
  location: "Berlin",
  followers: 1234,
  following: 321,
  createdAt: "Tue Mar 01 10:00:00 +0000 2022",
  ...over,
});

/** `info`'s answer for an account. */
const info = (over: Record<string, unknown> = {}) =>
  json({ status: "success", msg: "success", data: profile(over) });

/** What the directory makes of `profile()`. */
const LENA = {
  id: "1502834523",
  handle: "lena_k",
  name: "Lena K.",
  avatarUrl:
    "https://pbs.twimg.com/profile_images/1502834523/a1B2c3_200x200.jpg",
  followers: 1234,
};

/** An account as `search` lists it, under X's older field names. */
const listed = (n: number, over: Record<string, unknown> = {}) => ({
  id: String(7000 + n),
  name: `Lena ${n}`,
  screen_name: `Lena_${n}`,
  location: "",
  description: "",
  followers_count: 10 * n,
  profile_image_url_https: `https://pbs.twimg.com/profile_images/${7000 + n}/p_normal.jpg`,
  verified: false,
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

/** `search`'s answer. */
const found = (users: unknown[]) =>
  json({ users, has_next_page: false, next_cursor: "" });

const tooMany = (retryAfter?: string) =>
  json(
    { error: "Too Many Requests" },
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
 * A twitterapi.io that never answers. The request ends when its own time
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
      controller.enqueue(new TextEncoder().encode('{"status":'));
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
      /^\[x-directory\] lookup failed: (not_configured|rate_limited 429|unavailable ([0-9]{1,3}|timeout|unreachable|bad_answer|service_error))$/
    );
    expect(line).not.toContain(KEY);
    expect(line.toLowerCase()).not.toContain("lena");
  }
});

describe("the lookup of a handle", () => {
  test("one GET of the account, with the key in its header and eight seconds to answer", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const t = twitterapi();
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.byHandle(HANDLE)).toEqual(LENA);
      expect(t.calls).toHaveLength(1);
      const [{ url, init }] = t.calls;
      expect(url).toBe(INFO_URL);
      expect(init.headers).toEqual({ "X-API-Key": KEY });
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
    const t = twitterapi();
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of ["@Lena_K", "  lena_k ", "LENA_K", "@lena_k\n"])
      expect(await directory.byHandle(typed)).toEqual(LENA);
    expect(t.calls.map(({ url }) => url)).toEqual(Array(4).fill(INFO_URL));
  });

  test("what can't be a handle is held by nobody, and nobody is asked", async () => {
    const t = twitterapi();
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of [
      "",
      "@",
      "lena k",
      "lena.k",
      "lena-k",
      "léna",
      "a_handle_of_16ch",
      "lena_k?x=1&userName=other",
      "../search",
    ])
      expect(await directory.byHandle(typed)).toBeNull();
    expect(t.calls).toHaveLength(0);
    expect(errors).toEqual([]);
  });

  test("no such account: a 404, an answer that says so in its own words, or an account that can't be shown", async () => {
    for (const none of [
      () => json({ status: "error", msg: "User not found" }, 404),
      () => new Response("Not Found", { status: 404 }),
      // twitterapi.io's documented answer: always 200, in these words.
      () => json({ status: "error", msg: "user not found" }),
      () => json({ status: "error", msg: "User not found" }),
      () => json({ status: "error", msg: "User not found", data: null }),
      () => json({ status: "error", msg: "This user does not exist." }),
      // Even with an account beside it: the answer says there is none.
      () => json({ status: "error", msg: "user not found", data: profile() }),
      // A suspended account: nobody signs in with it, so nobody is invited.
      () =>
        json({
          status: "success",
          msg: "success",
          data: {
            unavailable: true,
            message: "This account is suspended",
            unavailableReason: "Suspended",
          },
        }),
      () =>
        json({ status: "success", data: { ...profile(), unavailable: true } }),
    ]) {
      const t = twitterapi(none);
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.byHandle(HANDLE)).toBeNull();
      expect(t.calls).toHaveLength(1);
    }
    // Nothing failed: nothing is logged.
    expect(errors).toEqual([]);
  });

  test("an error that doesn't say 'not found' is the lookup's own: never 'no such account'", async () => {
    // Used-up credits or a refused key, answered with 200: the member must
    // not read that the account doesn't exist.
    for (const body of [
      { status: "error" },
      { status: "error", msg: "" },
      { status: "error", msg: "Credits is not enough.Please recharge" },
      { status: "error", msg: "API key is invalid" },
      { status: "error", msg: 404 },
      { status: "error", msg: null, data: profile() },
      { status: "error", message: "user not found" },
    ]) {
      errors.length = 0;
      const t = twitterapi(() => json(body));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      const error = await failure(directory.byHandle(HANDLE));
      expect({ body, reason: error.reason }).toEqual({
        body,
        reason: "unavailable",
      });
      expect(errors).toEqual([
        "[x-directory] lookup failed: unavailable service_error",
      ]);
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
      const t = twitterapi(() => info({ name }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.name).toBe(kept);
    }
    // A name of control characters alone is none: the handle stands in.
    const t = twitterapi(() => info({ name: "\u0000\u0007\n" }));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect((await directory.byHandle(HANDLE))?.name).toBe("Lena_K");
    expect(errors).toEqual([]);
  });

  test("a picture's address longer than 500 characters is left out", async () => {
    const base = "https://pbs.twimg.com/profile_images/1/";
    const long = `${base}${"a".repeat(X_PICTURE_MAX_LENGTH - base.length + 1)}`;
    const fits = `${base}${"a".repeat(X_PICTURE_MAX_LENGTH - base.length)}`;
    expect(long).toHaveLength(X_PICTURE_MAX_LENGTH + 1);
    for (const [profilePicture, avatarUrl] of [
      [long, null],
      [fits, fits],
    ]) {
      const t = twitterapi(() => info({ profilePicture }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.avatarUrl).toBe(avatarUrl);
    }
  });

  test("never kept: two calls are two requests, and a handle's new holder is the answer", async () => {
    const c = clock();
    const t = twitterapi();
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
    t.state.answer = () => json({ status: "error", msg: "User not found" });
    expect(await directory.byHandle(HANDLE)).toBeNull();
    expect(await directory.byHandle(HANDLE)).toBeNull();
    t.state.answer = () => new Response("Not Found", { status: 404 });
    expect(await directory.byHandle(HANDLE)).toBeNull();
    // That nobody held it isn't kept either: somebody takes it, and is found.
    t.state.answer = () => info({ id: "424242" });
    expect((await directory.byHandle(HANDLE))?.id).toBe("424242");
    expect(t.calls).toHaveLength(7);
    expect(t.calls.map(({ url }) => url)).toEqual(Array(7).fill(INFO_URL));
  });

  test("two lookups at the same time are two requests", async () => {
    const answers: Array<(response: Response) => void> = [];
    const t = twitterapi(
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
    const t = twitterapi(({ url }) =>
      url.includes("/search?")
        ? found([listed(1, { id: LENA.id, screen_name: "Lena_K" })])
        : info({ id: "99887766" })
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect((await directory.search(HANDLE))[0].id).toBe(LENA.id);
    // The lookup asks for itself, and gets the handle's holder now.
    expect((await directory.byHandle(HANDLE))?.id).toBe("99887766");
    expect((await directory.byHandle(HANDLE))?.id).toBe("99887766");
    expect(t.calls.map(({ url }) => url)).toEqual([
      "https://api.twitterapi.io/twitter/user/search?query=lena_k",
      INFO_URL,
      INFO_URL,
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
      [{ name: null, userName: " @Lena_K " }, { name: "Lena_K" }],
      [{ profilePicture: undefined }, { avatarUrl: null }],
      [{ profilePicture: null }, { avatarUrl: null }],
      [{ profilePicture: "" }, { avatarUrl: null }],
      [{ followers: undefined }, { followers: null }],
      [{ followers: null }, { followers: null }],
      [{ followers: 0 }, { followers: 0 }],
    ];
    for (const [given, expected] of cases) {
      const t = twitterapi(() => info(given));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.byHandle(HANDLE)).toEqual({
        ...LENA,
        ...expected,
      });
    }
    expect(errors).toEqual([]);
  });

  test("the larger picture is asked for, and one that isn't https:// is none", async () => {
    const at = "https://pbs.twimg.com/profile_images/1502834523";
    const cases: Array<[string, string | null]> = [
      [`${at}/a1B2c3_normal.jpg`, `${at}/a1B2c3_200x200.jpg`],
      [`${at}/a1B2c3_normal.png`, `${at}/a1B2c3_200x200.png`],
      [`${at}/a1B2c3_NORMAL.JPG`, `${at}/a1B2c3_200x200.JPG`],
      [`${at}/a1B2c3_normal.jpg?v=2`, `${at}/a1B2c3_200x200.jpg?v=2`],
      // Only the size at the name's end, whatever the name says before it.
      [`${at}/my_normal.face_normal.jpg`, `${at}/my_normal.face_200x200.jpg`],
      [
        "https://abs.twimg.com/sticky/default_profile_images/default_profile_normal.png",
        "https://abs.twimg.com/sticky/default_profile_images/default_profile_200x200.png",
      ],
      // Not X's small picture: as it is.
      [`${at}/a1B2c3_400x400.jpg`, `${at}/a1B2c3_400x400.jpg`],
      [`${at}/a1B2c3.jpg`, `${at}/a1B2c3.jpg`],
      [`${at}/_normal/a1B2c3.jpg`, `${at}/_normal/a1B2c3.jpg`],
      // Not an https:// address: no picture.
      ["http://pbs.twimg.com/profile_images/1/a_normal.jpg", null],
      ["//pbs.twimg.com/profile_images/1/a_normal.jpg", null],
      ["/profile_images/1/a_normal.jpg", null],
      ["data:image/png;base64,iVBORw0KGgo=", null],
      ["javascript:alert(1)", null],
      ["ftp://pbs.twimg.com/a_normal.jpg", null],
      ["https://", null],
      ["not an address", null],
    ];
    for (const [given, expected] of cases) {
      const t = twitterapi(() => info({ profilePicture: given }));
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
    const t = twitterapi(answer);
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
      { data: profile() },
      { status: "ok", data: profile() },
      { status: "SUCCESS", data: profile() },
      { status: true, data: profile() },
      { status: "success" },
      { status: "success", data: null },
      { status: "success", data: "lena_k" },
      { status: "success", data: [profile()] },
      { status: "success", user: profile() },
      // The handle: missing, not a text, not a handle.
      { status: "success", data: profile({ userName: undefined }) },
      { status: "success", data: profile({ userName: null }) },
      { status: "success", data: profile({ userName: 7 }) },
      { status: "success", data: profile({ userName: "" }) },
      { status: "success", data: profile({ userName: "@" }) },
      { status: "success", data: profile({ userName: "lena k" }) },
      { status: "success", data: profile({ userName: "lena.k" }) },
      { status: "success", data: profile({ userName: "a_handle_of_16ch" }) },
      // What an account holds besides, in another shape than twitterapi.io's.
      { status: "success", data: profile({ name: 7 }) },
      { status: "success", data: profile({ name: { first: "Lena" } }) },
      { status: "success", data: profile({ profilePicture: 7 }) },
      { status: "success", data: profile({ profilePicture: ["a.jpg"] }) },
      { status: "success", data: profile({ followers: "1234" }) },
      { status: "success", data: profile({ followers: -1 }) },
      { status: "success", data: profile({ followers: 12.5 }) },
      { status: "success", data: profile({ followers: [1234] }) },
    ];
    for (const body of bad)
      expect({ body, line: await refused(() => json(body)) }).toEqual({
        body,
        line: "[x-directory] lookup failed: unavailable bad_answer",
      });
    // A count too large to be a number, and what isn't JSON at all.
    for (const text of [
      '{"status":"success","data":{"id":"1502834523","userName":"Lena_K","followers":1e999}}',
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
      const t = twitterapi(() => info({ id }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.id).toBe(id);
    }
  });

  test("an answer about another handle than the one asked for is unavailable", async () => {
    expect(await refused(() => info({ userName: "peter_k" }))).toBe(
      "[x-directory] lookup failed: unavailable bad_answer"
    );
    // The same handle in X's own spelling is the one asked for.
    for (const userName of ["LENA_K", "@Lena_K", " Lena_K "]) {
      const t = twitterapi(() => info({ userName }));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await directory.byHandle(HANDLE))?.handle).toBe("lena_k");
    }
  });

  test("a status that isn't a success, whatever comes with it", async () => {
    // Even a good account in the body doesn't count then.
    for (const status of [400, 401, 402, 403, 405, 500, 502, 503])
      expect(
        await refused(() => new Response(JSON.stringify(profile()), { status }))
      ).toBe(`[x-directory] lookup failed: unavailable ${status}`);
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
      fetch: twitterapi(inTurn(() => limited.response, info)).impl,
      sleep: waiting().sleep,
    });
    expect(await again.byHandle(HANDLE)).toEqual(LENA);
    expect(limited.state.letGo).toBe(true);

    // A second 429, a status that isn't a success, and a 404.
    for (const status of [429, 503, 404]) {
      errors.length = 0;
      const [first, second] = [unread(429), unread(status)];
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: twitterapi(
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
  test("the request is made once more, after a little over 5 seconds", async () => {
    expect(X_RATE_LIMIT_WAIT_MS).toBe(5_200);
    const w = waiting();
    const t = twitterapi(inTurn(tooMany, info));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    expect(await directory.byHandle(HANDLE)).toEqual(LENA);
    expect(w.waits).toEqual([5_200]);
    // The same request, with its own time limit.
    expect(t.calls.map(({ url }) => url)).toEqual([INFO_URL, INFO_URL]);
    expect(t.calls[1].init.headers).toEqual({ "X-API-Key": KEY });
    expect(t.calls[1].init.signal).toBeInstanceOf(AbortSignal);
    expect(t.calls[1].init.signal).not.toBe(t.calls[0].init.signal);
    // It worked in the end: nothing failed.
    expect(errors).toEqual([]);
  });

  test("the wait is the one the answer asks for, if it is a time, and 6 seconds at the most", async () => {
    expect(X_RATE_LIMIT_MAX_WAIT_MS).toBe(6_000);
    const cases: Array<[string | undefined, number]> = [
      ["1", 1_000],
      ["2", 2_000],
      ["5", 5_000],
      ["0.5", 500],
      ["0.0004", 1],
      ["6", 6_000],
      ["7", 6_000],
      ["30", 6_000],
      ["86400", 6_000],
      // No time, or none that makes sense: a little over 5 seconds.
      [undefined, 5_200],
      ["", 5_200],
      ["0", 5_200],
      ["-3", 5_200],
      ["soon", 5_200],
      ["Infinity", 5_200],
      ["NaN", 5_200],
      ["Wed, 11 Nov 2026 21:30:00 GMT", 5_200],
    ];
    for (const [retryAfter, expected] of cases) {
      const w = waiting();
      const t = twitterapi(inTurn(() => tooMany(retryAfter), info));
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
    const t = twitterapi(inTurn(tooMany, info));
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
    expect(waits).toEqual([5_200]);
    expect(t.calls).toHaveLength(1);
    wait.resolve();
    expect(await lookup).toEqual(LENA);
    expect(t.calls).toHaveLength(2);
  });

  test("without a wait of its own the directory waits by the clock", async () => {
    const t = twitterapi(inTurn(() => tooMany("0.05"), info));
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
    const t = twitterapi(inTurn(tooMany, tooMany));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    const error = await failure(directory.byHandle(HANDLE));
    expect(error.reason).toBe("rate_limited");
    expect(t.calls).toHaveLength(2);
    expect(w.waits).toEqual([5_200]);
    expect(errors).toEqual(["[x-directory] lookup failed: rate_limited 429"]);
  });

  test("the second answer counts as any answer does", async () => {
    const outcomes: Array<[() => Response, unknown]> = [
      [() => json({ status: "error", msg: "User not found" }, 404), null],
      [() => json({ status: "error", msg: "User not found" }), null],
      [() => json({}, 503), "[x-directory] lookup failed: unavailable 503"],
      [
        () => json({ status: "success" }),
        "[x-directory] lookup failed: unavailable bad_answer",
      ],
    ];
    for (const [second, expected] of outcomes) {
      errors.length = 0;
      const w = waiting();
      const t = twitterapi(inTurn(tooMany, second));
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
    for (const status of [400, 401, 404, 500, 503]) {
      const w = waiting();
      const t = twitterapi(() => json({}, status));
      const directory = createXDirectory({
        apiKey: KEY,
        fetch: t.impl,
        sleep: w.sleep,
      });
      await directory.byHandle(HANDLE).catch(() => {});
      expect(t.calls).toHaveLength(1);
      expect(w.waits).toEqual([]);
    }
  });

  test("a search is tried again the same way", async () => {
    const w = waiting();
    const t = twitterapi(
      inTurn(
        () => tooMany("3"),
        () => found([listed(1)])
      )
    );
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      sleep: w.sleep,
    });
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(w.waits).toEqual([3_000]);
    expect(t.calls.map(({ url }) => url)).toEqual(
      Array(2).fill("https://api.twitterapi.io/twitter/user/search?query=lena")
    );

    errors.length = 0;
    const twice = twitterapi(inTurn(tooMany, tooMany));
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
    const t = twitterapi();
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
  const SEARCH_URL = "https://api.twitterapi.io/twitter/user/search?query=";

  test("one GET of the accounts that match, with the key in its header", async () => {
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const t = twitterapi(() => found([listed(1), listed(2)]));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.search("lena")).toEqual([account(1), account(2)]);
      expect(t.calls).toHaveLength(1);
      const [{ url, init }] = t.calls;
      expect(url).toBe(`${SEARCH_URL}lena`);
      expect(init.headers).toEqual({ "X-API-Key": KEY });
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
      ["lena&userName=other", "lena%26username%3Dother"],
      ["lena#k?", "lena%23k%3F"],
      ["léna", "l%C3%A9na"],
      ["le/../na", "le%2F..%2Fna"],
    ];
    for (const [typed, asked] of cases) {
      const t = twitterapi(() => found([]));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect(await directory.search(typed)).toEqual([]);
      expect(t.calls.map(({ url }) => url)).toEqual([`${SEARCH_URL}${asked}`]);
    }
  });

  test("fewer than 2 characters, or more than X's longest name, answer nothing without asking", async () => {
    expect(X_SEARCH_MAX_LENGTH).toBe(50);
    const t = twitterapi(() => found([listed(1)]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of [
      "",
      " ",
      "l",
      "@l",
      " l ",
      "@",
      "@@",
      "\u{1F600}",
      "l".repeat(51),
      `@${"l".repeat(51)}`,
    ])
      expect({ typed, found: await directory.search(typed) }).toEqual({
        typed,
        found: [],
      });
    expect(t.calls).toHaveLength(0);
    // Two characters, and fifty, are asked about.
    for (const typed of ["le", "@le", "\u{1F600}\u{1F600}", "l".repeat(50)])
      expect(await directory.search(typed)).toEqual([account(1)]);
    expect(t.calls).toHaveLength(3);
    expect(errors).toEqual([]);
  });

  test("an account's fields, under either name for its handle", async () => {
    const t = twitterapi(() =>
      found([
        listed(1),
        // The newer name wins over the older one.
        listed(2, { username: "Lena_Two", screen_name: "old_name" }),
        listed(3, { username: "", screen_name: "Lena_Three" }),
        listed(4, { username: null, screen_name: " @Lena_Four ", name: "" }),
        listed(5, { name: null, followers_count: null }),
        listed(6, { name: "  ", profile_image_url_https: null }),
        listed(7, {
          name: undefined,
          followers_count: undefined,
          profile_image_url_https: "http://pbs.twimg.com/p_normal.jpg",
        }),
      ])
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("lena")).toEqual([
      account(1),
      { ...account(2), handle: "lena_two" },
      { ...account(3), handle: "lena_three" },
      { ...account(4), handle: "lena_four", name: "Lena_Four" },
      { ...account(5), name: "Lena_5", followers: null },
      { ...account(6), name: "Lena_6", avatarUrl: null },
      { ...account(7), name: "Lena_7", followers: null, avatarUrl: null },
    ]);
  });

  test("at most 8 accounts, in twitterapi.io's order", async () => {
    expect(X_SEARCH_MAX_ACCOUNTS).toBe(8);
    const t = twitterapi(() =>
      found(Array.from({ length: 12 }, (_, i) => listed(i + 1)))
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("lena")).toEqual(
      Array.from({ length: 8 }, (_, i) => account(i + 1))
    );
    // Exactly 8 are all there.
    const eight = twitterapi(() =>
      found(Array.from({ length: 8 }, (_, i) => listed(i + 1)))
    );
    expect(
      await createXDirectory({ apiKey: KEY, fetch: eight.impl }).search("lena")
    ).toHaveLength(8);
  });

  test("none twice, by id or by handle; one whose handle is none is left out", async () => {
    const t = twitterapi(() =>
      found([
        listed(1),
        listed(1),
        // The same account under a handle it had before.
        listed(1, { screen_name: "Lena_Before" }),
        // Another id that claims a handle already there.
        listed(2, { screen_name: "LENA_1" }),
        listed(3, { screen_name: null }),
        listed(4, { screen_name: "" }),
        listed(5, { screen_name: "not a handle" }),
        listed(6, { screen_name: "a_handle_of_16ch" }),
        listed(7, { screen_name: undefined, username: undefined }),
        // A handle of digits alone is one, and not taken for an id.
        listed(8, { screen_name: "7001" }),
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
      { status: "error", msg: "Something went wrong" },
      { users: null },
      { users: {} },
      { users: "lena" },
      { accounts: [listed(1)] },
      { users: [null] },
      { users: ["lena_1"] },
      { users: [[listed(1)]] },
      // An account without an id that is one makes the whole answer none.
      { users: [listed(1), listed(2, { id: undefined })] },
      { users: [listed(1), listed(2, { id: 7002 })] },
      { users: [listed(1), listed(2, { id: "" })] },
      { users: [listed(1), listed(2, { id: "07002" })] },
      { users: [listed(1), listed(2, { id: "fake_lena" })] },
      // And so does one in another shape than twitterapi.io's.
      { users: [listed(1), listed(2, { screen_name: 7 })] },
      { users: [listed(1), listed(2, { username: ["lena"] })] },
      { users: [listed(1), listed(2, { name: 7 })] },
      { users: [listed(1), listed(2, { followers_count: "20" })] },
      { users: [listed(1), listed(2, { followers_count: -20 })] },
      { users: [listed(1), listed(2, { profile_image_url_https: 7 })] },
    ];
    for (const body of bad) {
      errors.length = 0;
      const t = twitterapi(() => json(body));
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      const error = await failure(directory.search("lena"));
      expect({ body, reason: error.reason, errors }).toEqual({
        body,
        reason: "unavailable",
        errors: ["[x-directory] lookup failed: unavailable bad_answer"],
      });
    }
    // What isn't JSON, and a status that isn't a success: a 404 too, which
    // only says "no such account" where one account was asked for.
    for (const [answer, line] of [
      [() => new Response("<html>"), "unavailable bad_answer"],
      [() => json({ users: [] }, 404), "unavailable 404"],
      [() => json({ users: [listed(1)] }, 500), "unavailable 500"],
    ] as Array<[() => Response, string]>) {
      errors.length = 0;
      const t = twitterapi(answer);
      const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
      expect((await failure(directory.search("lena"))).reason).toBe(
        "unavailable"
      );
      expect(errors).toEqual([`[x-directory] lookup failed: ${line}`]);
    }
  });

  test("an answer is kept for 15 minutes, and asked for again after", async () => {
    expect(X_SEARCH_KEEP_MS).toBe(900_000);
    const c = clock();
    const t = twitterapi(() => found([listed(1)]));
    const directory = createXDirectory({
      apiKey: KEY,
      fetch: t.impl,
      now: c.now,
    });
    const started = c.state.time;
    expect(await directory.search("lena")).toEqual([account(1)]);
    // twitterapi.io would answer differently now; nobody asks it.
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
    const t = twitterapi(() => {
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

  test("what is typed in other capitals, with '@' or more spaces is the same query", async () => {
    const t = twitterapi(() => found([listed(1)]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    for (const typed of ["lena k", "@Lena K", " LENA   k ", "lena\tk"])
      expect(await directory.search(typed)).toEqual([account(1)]);
    expect(t.calls).toHaveLength(1);
    // Another text is another query.
    await directory.search("lenak");
    await directory.search("lena");
    expect(t.calls.map(({ url }) => url)).toEqual([
      `${SEARCH_URL}lena+k`,
      `${SEARCH_URL}lenak`,
      `${SEARCH_URL}lena`,
    ]);
  });

  test("a search that found nobody is kept as well", async () => {
    const t = twitterapi(() => found([]));
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    expect(await directory.search("nobody here")).toEqual([]);
    expect(await directory.search("nobody here")).toEqual([]);
    expect(t.calls).toHaveLength(1);
  });

  test("a failed search is not kept: the next one asks again", async () => {
    const w = waiting();
    const t = twitterapi(
      inTurn(
        () => json({}, 503),
        () => json({ users: "?" }),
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
    const t = twitterapi(({ url }) =>
      url.endsWith("=lena") ? found([listed(1)]) : json({}, 500)
    );
    const directory = createXDirectory({ apiKey: KEY, fetch: t.impl });
    await directory.search("lena");
    await failure(directory.search("peter"));
    expect(await directory.search("lena")).toEqual([account(1)]);
    expect(t.calls).toHaveLength(2);
  });

  test("those who ask for the same at the same time share one request", async () => {
    let answer!: (response: Response) => void;
    const t = twitterapi(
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
    const t = twitterapi(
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
    const t = twitterapi(() => found([listed(1), listed(2)]));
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
  });

  test("at most 500 queries are kept: the oldest goes first", async () => {
    expect(X_SEARCH_KEEP_QUERIES).toBe(500);
    const t = twitterapi(() => found([listed(1)]));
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
    const t = twitterapi(() => found([listed(1)]));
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
    const t = twitterapi(() => found([listed(1)]));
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
    const t = twitterapi(() => found([listed(1)]));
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
      ["lena​", null],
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
});

describe("the key and the handle", () => {
  test("never appear in a log line or in the error a lookup fails with", async () => {
    // Everything that could repeat them: what the network throws, and what
    // twitterapi.io answers.
    const says = `${INFO_URL} with X-API-Key ${KEY}`;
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
      () => json({ status: "error", msg: `Invalid API key: ${says}` }, 401),
      () => json({ message: says }, 500),
      () => new Response(`<html>${says}</html>`, { status: 200 }),
      () => new Response(`<html>${says}</html>`, { status: 502 }),
      () => json({ status: "success", msg: says, data: { key: KEY } }),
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
        fetch: twitterapi(leak).impl,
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
      expect(all).not.toContain("twitterapi.io");
    }
    const logged = errors.join("\n");
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain(HANDLE);
    expect(logged).not.toContain("twitterapi.io");
  });

  test("a good answer that repeats the key gives exactly an account", async () => {
    const t = twitterapi(() =>
      json({
        status: "success",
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
    const searched = twitterapi(() =>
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
