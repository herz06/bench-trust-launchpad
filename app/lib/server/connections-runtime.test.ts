import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createConnectionsDependencies,
  TokenOpenerNotConfiguredError,
  type ConnectionsRuntimeParts,
} from "./connections-runtime";
import { invitationMail, type Mail } from "./mailer";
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
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => spy.mockRestore());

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
    expect(errors).toEqual(["[connections] invitation mail: no mailer"]);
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
