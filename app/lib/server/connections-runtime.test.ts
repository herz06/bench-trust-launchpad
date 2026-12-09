import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import type { ConnectionsAction } from "./connections-handlers";
import {
  connectionsDependencies,
  createConnectionsDependencies,
  TokenOpenerNotConfiguredError,
  type ConnectionsRuntimeParts,
} from "./connections-runtime";
import { invitationMail, type Mail } from "./mailer";
import { limitersFollowSystemTime } from "./test-clock";
import { TEST_APP_ORIGIN } from "./test-env";
import type { OpenOutcome } from "./token-opening";
import { XDirectoryError, type XAccount, type XDirectory } from "./x-directory";

const ME = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const LENA: XAccount = {
  id: "1790000000000000001",
  handle: "lena",
  name: "Lena B",
  avatarUrl: "https://pbs.twimg.com/lena_200x200.jpg",
  followers: 12,
};

let errors: string[];
let spy: ReturnType<typeof spyOn>;
let undoClock: () => void;
beforeEach(() => {
  undoClock = limitersFollowSystemTime();
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  undoClock();
  spy.mockRestore();
  setSystemTime();
});

/** The runtime over parts a test steers; what was asked of them, and the tasks left for after the answer. */
function runtime(overrides: Partial<ConnectionsRuntimeParts> = {}) {
  const asked: string[] = [];
  const later: Array<() => Promise<void>> = [];
  const mails: Mail[] = [];
  const directory: XDirectory = {
    byHandle: async (handle) => {
      asked.push(`byHandle ${handle}`);
      return handle === "lena" ? LENA : null;
    },
    search: async (query) => {
      asked.push(`search ${query}`);
      return [LENA];
    },
  };
  const deps = createConnectionsDependencies({
    after: (task) => {
      later.push(task);
    },
    sessionUser: async () => ({
      id: ME,
      xUserId: "x_me",
      onboardedAt: new Date(1_762_800_000_000),
    }),
    acceptedTerms: async (memberId) => {
      asked.push(`terms ${memberId}`);
      return true;
    },
    directory: async () => directory,
    mailer: async () => ({
      send: async (mail) => {
        mails.push(mail);
        return true;
      },
    }),
    openTokens: async (a, b) => {
      asked.push(`open ${a} ${b}`);
      return [{ status: "opened" }, { status: "already-open" }];
    },
    appUrl: "https://bench.example",
    allow: () => true,
    sameOrigin: () => true,
    isNetworkMember: async () => true,
    overview: async () => {
      throw new Error("not asked for here");
    },
    assertInvitesLeft: async () => {
      throw new Error("not asked for here");
    },
    sendInvite: async () => {
      throw new Error("not asked for here");
    },
    acceptInvite: async () => {
      throw new Error("not asked for here");
    },
    now: () => 1_762_900_123_456,
    ...overrides,
  });
  /** Runs what was left for after the answer. */
  const runLater = async () => {
    for (const task of later.splice(0)) await task();
  };
  return { deps, asked, later, mails, runLater };
}

describe("who asks", () => {
  test("nobody is signed in: nobody", async () => {
    const w = runtime({ sessionUser: async () => null });
    expect(await w.deps.member()).toBeNull();
    expect(w.asked).toEqual([]);
  });

  test("set up: finished signing up, and the terms as they stand accepted", async () => {
    const w = runtime();
    expect(await w.deps.member()).toEqual({
      id: ME,
      xUserId: "x_me",
      setUp: true,
    });
    expect(w.asked).toEqual([`terms ${ME}`]);
  });

  test("not set up without the terms, and not without a finished sign-up", async () => {
    const noTerms = runtime({ acceptedTerms: async () => false });
    expect((await noTerms.deps.member())?.setUp).toBe(false);
    const half = runtime({
      sessionUser: async () => ({ id: ME, xUserId: "x_me", onboardedAt: null }),
    });
    expect((await half.deps.member())?.setUp).toBe(false);
  });

  test("a member is their id, their X account and that: nothing else of their row", async () => {
    const w = runtime({
      sessionUser: async () =>
        ({
          id: ME,
          xUserId: "x_me",
          onboardedAt: new Date(),
          email: "me@example.com",
          walletCiphertext: "sealed",
          walletLookupHash: "hash",
        }) as never,
    });
    expect(Object.keys((await w.deps.member())!).sort()).toEqual([
      "id",
      "setUp",
      "xUserId",
    ]);
  });
});

describe("the lookup of a handle", () => {
  test("the account that holds it, field by field; nobody where nobody holds it", async () => {
    const w = runtime();
    expect(await w.deps.lookUp("lena")).toEqual({
      kind: "found",
      account: LENA,
    });
    expect(await w.deps.lookUp("nobody")).toEqual({ kind: "none" });
    expect(w.asked).toEqual(["byHandle lena", "byHandle nobody"]);
  });

  test("told to wait is busy; every other failure is unavailable; none rejects", async () => {
    const failing = (error: unknown) =>
      runtime({
        directory: async () => ({
          byHandle: async () => {
            throw error;
          },
          search: async () => {
            throw error;
          },
        }),
      });
    expect(
      await failing(new XDirectoryError("rate_limited")).deps.lookUp("lena")
    ).toEqual({ kind: "busy" });
    for (const error of [
      new XDirectoryError("unavailable"),
      new XDirectoryError("not_configured"),
      new Error("fetch failed: twitterapi-secret"),
      "boom",
    ])
      expect(await failing(error).deps.lookUp("lena")).toEqual({
        kind: "unavailable",
      });
    // A directory that can't be made at all.
    const none = runtime({
      directory: async () => {
        throw new Error("no directory");
      },
    });
    expect(await none.deps.lookUp("lena")).toEqual({ kind: "unavailable" });
    expect(await none.deps.search("lena")).toBeNull();
    // What failed is the directory's to log, not this module's.
    expect(errors).toEqual([]);
  });

  test("a handle as X writes it", () => {
    const w = runtime();
    expect(w.deps.normalizeHandle(" @Lena ")).toBe("lena");
    expect(w.deps.normalizeHandle("lena.b")).toBeNull();
  });
});

describe("a search", () => {
  test("the accounts without their ids", async () => {
    const w = runtime();
    expect(await w.deps.search("len")).toEqual([
      {
        handle: "lena",
        name: "Lena B",
        avatarUrl: "https://pbs.twimg.com/lena_200x200.jpg",
        followers: 12,
      },
    ]);
    expect(w.asked).toEqual(["search len"]);
  });

  test("a search that fails is no answer, and doesn't reject", async () => {
    const w = runtime({
      directory: async () => ({
        byHandle: async () => null,
        search: async () => {
          throw new XDirectoryError("unavailable");
        },
      }),
    });
    expect(await w.deps.search("len")).toBeNull();
  });
});

describe("what follows an answer", () => {
  test("the mail that an invitation is waiting goes out after the answer, to the address and with Bench's own link", async () => {
    const w = runtime();
    w.deps.mailInvitation("lena@example.com");
    // Nothing yet: the request's answer doesn't wait for it.
    expect(w.mails).toEqual([]);
    expect(w.later).toHaveLength(1);
    await w.runLater();
    expect(w.mails).toEqual([
      invitationMail({
        to: "lena@example.com",
        appUrl: "https://bench.example",
      }),
    ]);
    expect(errors).toEqual([]);
  });

  test("no mailer: one fixed line, without the address, and nothing thrown", async () => {
    const w = runtime({
      mailer: async () => {
        throw new Error("resend-secret lena@example.com");
      },
    });
    w.deps.mailInvitation("lena@example.com");
    await w.runLater();
    expect(errors).toEqual([
      "[mail-alert] [connections] invitation mail: no mailer",
    ]);
  });

  test("the two members' tokens are opened after the answer", async () => {
    const w = runtime();
    w.deps.openTokens(ME, OTHER);
    expect(w.asked).toEqual([]);
    await w.runLater();
    expect(w.asked).toEqual([`open ${ME} ${OTHER}`]);
    expect(errors).toEqual([]);
  });

  test("a token that couldn't be opened is logged by its kind, and by nothing of the member", async () => {
    const outcomes: OpenOutcome[] = [
      { status: "failed", kind: "upload-failed", cause: new Error(ME) },
      { status: "failed", kind: "send-failed" },
    ];
    const w = runtime({ openTokens: async () => outcomes });
    w.deps.openTokens(ME, OTHER);
    await w.runLater();
    expect(errors).toEqual([
      "[connections] token not opened: upload-failed",
      "[connections] token not opened: send-failed",
    ]);
    // An opener that throws: one fixed line, nothing of the error.
    const broken = runtime({
      openTokens: async () => {
        throw new Error(`rpc-secret ${ME}`);
      },
    });
    broken.deps.openTokens(ME, OTHER);
    await broken.runLater();
    expect(errors.at(-1)).toBe("[connections] token not opened: error");
    // A server that can't open tokens at all says so, in its own fixed line.
    const unset = runtime({
      openTokens: async () => {
        throw new TokenOpenerNotConfiguredError();
      },
    });
    unset.deps.openTokens(ME, OTHER);
    await unset.runLater();
    expect(errors.at(-1)).toBe(
      "[connections] token not opened: not_configured"
    );
    for (const line of errors) {
      expect(line).not.toContain(ME);
      expect(line).not.toContain("secret");
    }
  });
});

describe("the rest is passed through", () => {
  test("the clock, the limit, the network check and the same-origin check are the parts' own", async () => {
    const w = runtime({
      allow: (memberId, what) => memberId === ME && what === "invite",
      sameOrigin: (request) => request.headers.get("origin") === "ok",
      isNetworkMember: async (member) => member.xUserId === "x_me",
    });
    expect(w.deps.now()).toBe(1_762_900_123_456);
    expect(w.deps.allow(ME, "invite")).toBe(true);
    expect(w.deps.allow(ME, "accept")).toBe(false);
    expect(await w.deps.isNetworkMember({ xUserId: "x_me" })).toBe(true);
    expect(await w.deps.isNetworkMember({ xUserId: "x_other" })).toBe(false);
    expect(
      w.deps.sameOrigin(
        new Request("http://localhost/x", { headers: { origin: "ok" } })
      )
    ).toBe(true);
  });
});

describe("this server's own dependencies: what the route files pass", () => {
  const MINUTE = 60_000;

  test("each route's limit per member and ten minutes: 300 lists, 240 searches, 20 invites, 120 accepts", () => {
    const deps = connectionsDependencies(() => {});
    const limits: Record<ConnectionsAction, number> = {
      list: 300,
      // Two a pause in typing since 2026-12-09: the search and the typed handle's account.
      search: 240,
      invite: 20,
      // Accepting has no limit of its own (decided 2026-11-23): only a guard against scripts.
      accept: 120,
    };
    const start = new Date("2026-11-12T12:00:00Z");
    for (const [what, limit] of Object.entries(limits) as Array<
      [ConnectionsAction, number]
    >) {
      // A member nobody has counted yet: the limiters live as long as the process.
      const member = crypto.randomUUID();
      setSystemTime(start);
      for (let asked = 0; asked < limit; asked++)
        expect(deps.allow(member, what)).toBe(true);
      expect(deps.allow(member, what)).toBe(false);
      // Another member, and the same member's other routes, are untouched.
      expect(deps.allow(crypto.randomUUID(), what)).toBe(true);
      setSystemTime(new Date(start.getTime() + 10 * MINUTE - 1));
      expect(deps.allow(member, what)).toBe(false);
      setSystemTime(new Date(start.getTime() + 10 * MINUTE));
      expect(deps.allow(member, what)).toBe(true);
    }
  });

  test("Bench's own origin for a POST and no other", () => {
    const { sameOrigin } = connectionsDependencies(() => {});
    const from = (origin?: string) =>
      new Request(`${TEST_APP_ORIGIN}/api/connections/accept`, {
        method: "POST",
        headers: origin === undefined ? {} : { origin },
      });
    expect(sameOrigin(from(TEST_APP_ORIGIN))).toBe(true);
    for (const origin of [
      undefined,
      "null",
      "https://evil.example",
      `${TEST_APP_ORIGIN}.evil.example`,
    ])
      expect(sameOrigin(from(origin))).toBe(false);
  });

  test("a server that can't open tokens says so in one fixed line, once the answer is out", async () => {
    const later: Array<() => Promise<void>> = [];
    const deps = connectionsDependencies((task) => void later.push(task));
    deps.openTokens(ME, OTHER);
    // Nothing ran yet: it is left for after the answer.
    expect(later).toHaveLength(1);
    expect(errors).toEqual([]);
    for (const task of later) await task();
    // The tests' settings name no key to open tokens with.
    expect(errors).toEqual(["[connections] token not opened: not_configured"]);
  });
});

describe("the connections routes", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** Each route file, what it answers, and the handler it hands the request to. */
  const ROUTES: Array<[string, "GET" | "POST", string]> = [
    ["app/api/connections/route.ts", "GET", "handleConnectionsOverview"],
    ["app/api/connections/search/route.ts", "GET", "handleConnectionsSearch"],
    ["app/api/connections/invites/route.ts", "POST", "handleInvite"],
    ["app/api/connections/accept/route.ts", "POST", "handleAccept"],
  ];
  /** A source without its comments: what it does, not what it says about itself. */
  const codeOf = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("each hands the request to its handler with this server's dependencies and Next's `after`, and answers nothing of its own", () => {
    for (const [file, method, handler] of ROUTES) {
      const source = codeOf(readFileSync(path.join(ROOT, file), "utf8"));
      const returns = [...source.matchAll(/\breturn\b[^;]*;/g)].map(
        ([statement]) => statement.replace(/\s+/g, " ")
      );
      expect({ file, returns }).toEqual({
        file,
        returns: [
          `return ${handler}(request, connectionsDependencies(after));`,
        ],
      });
      // What follows an answer is kept alive by Next's own `after`.
      expect(source).toContain('import { after } from "next/server";');
      // One method, and no answer made in the route itself.
      expect({
        file,
        methods: [
          ...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g),
        ].map(([, name]) => name),
      }).toEqual({ file, methods: [method] });
      expect({ file, own: /\bResponse\b/.test(source) }).toEqual({
        file,
        own: false,
      });
      // Answered on every request, never at build time.
      expect(source).toContain('export const dynamic = "force-dynamic";');
    }
  });

  test("a POST from another origin is refused before any session or database", async () => {
    const modules = await Promise.all([
      import("@/app/api/connections/invites/route"),
      import("@/app/api/connections/accept/route"),
    ]);
    for (const { POST, dynamic } of modules) {
      expect(dynamic).toBe("force-dynamic");
      for (const origin of ["https://evil.example", undefined]) {
        const response = await POST(
          new Request(`${TEST_APP_ORIGIN}/api/connections/x`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(origin === undefined ? {} : { origin }),
            },
            body: JSON.stringify({ handle: "lena", requestId: ME }),
          })
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "forbidden",
            message: "Send connections requests from Bench's own page",
          },
        });
      }
    }
    expect(errors).toEqual([]);
  });

  test("a GET names no origin and is not refused for it; without a session to read, it answers that connections are unavailable, never anyone's lists", async () => {
    // Outside a request there are no cookies to read: the session's code
    // fails, and the routes answer 503 with a fixed line.
    const routes = await Promise.all([
      import("@/app/api/connections/route"),
      import("@/app/api/connections/search/route"),
    ]);
    const lines: string[] = [];
    for (const [index, { GET, dynamic }] of routes.entries()) {
      expect(dynamic).toBe("force-dynamic");
      const response = await GET(
        new Request(
          `${TEST_APP_ORIGIN}/api/connections${index === 0 ? "" : "/search?q=lena"}`
        )
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        error: {
          code: "unavailable",
          message: "Connections aren't available right now",
        },
      });
      lines.push(...errors.splice(0));
    }
    expect(lines).toEqual([
      "[connections] list failed",
      "[connections] search failed",
    ]);
  });
});
