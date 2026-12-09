import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ConnectionsErrorCode,
  ConnectionsErrorPayload,
  ConnectionsOverview,
} from "../connections/types";
import {
  handleAccept,
  handleConnectionsOverview,
  handleConnectionsSearch,
  handleInvite,
  type ConnectionsHandlerDependencies,
  type ConnectionsMember,
  type XLookup,
} from "./connections-handlers";
import { InviteError } from "./invites";

const ME: ConnectionsMember = {
  id: "11111111-1111-4111-8111-111111111111",
  xUserId: "1001",
  setUp: true,
};
const OTHER = "22222222-2222-4222-8222-222222222222";
const INVITE = "33333333-3333-4333-8333-333333333333";
/** The server's clock, in milliseconds. */
const NOW = 1_762_900_123_456;
const OVERVIEW: ConnectionsOverview = {
  totals: { received: 0, sent: 1, connected: 0 },
  received: [],
  sent: [
    {
      requestId: INVITE,
      at: 1_794_400_000,
      to: { xHandle: "mira", name: "Mira", avatarUrl: null },
    },
  ],
  connected: [],
};
const MIRA = {
  id: "2002",
  handle: "mira",
  name: "Mira",
  avatarUrl: "https://pbs.twimg.com/mira_200x200.jpg",
  followers: 12,
};

let asked: string[];
let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  asked = [];
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => spy.mockRestore());

function deps(
  overrides: Partial<ConnectionsHandlerDependencies> = {}
): ConnectionsHandlerDependencies {
  return {
    sameOrigin: () => true,
    member: async () => ME,
    isNetworkMember: async () => true,
    allow: (memberId, what) => {
      asked.push(`allow ${what}`);
      return memberId === ME.id;
    },
    overview: async (me, limits) => {
      asked.push(`overview ${me.id} ${me.xUserId} ${JSON.stringify(limits)}`);
      return OVERVIEW;
    },
    normalizeHandle: (typed) => {
      const handle = typed.trim().replace(/^@/, "").toLowerCase();
      return /^[a-z0-9_]{1,15}$/.test(handle) ? handle : null;
    },
    assertInvitesLeft: async (memberId) => {
      asked.push(`invitesLeft ${memberId}`);
    },
    lookUp: async (handle) => {
      asked.push(`lookUp ${handle}`);
      return { kind: "found", account: { ...MIRA, handle } };
    },
    search: async (query) => {
      asked.push(`search ${query}`);
      return [MIRA];
    },
    sendInvite: async (me, invitee) => {
      asked.push(`sendInvite ${me.id} ${JSON.stringify(invitee)}`);
      return { requestId: INVITE, mailTo: null };
    },
    acceptInvite: async (me, requestId) => {
      asked.push(`acceptInvite ${me.id} ${requestId}`);
      return { otherMemberId: OTHER };
    },
    mailInvitation: (to) => {
      asked.push(`mail ${to}`);
    },
    openTokens: (a, b) => {
      asked.push(`openTokens ${a} ${b}`);
    },
    now: () => NOW,
    ...overrides,
  };
}

const get = (path: string) => new Request(`http://localhost:3002${path}`);
const post = (path: string, body: unknown) =>
  new Request(`http://localhost:3002${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const refused = async (response: Response) => {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = (await response.json()) as ConnectionsErrorPayload;
  return [response.status, body.error.code];
};

/** Each route, asked for something it would answer. */
const ROUTES: Array<
  [string, (d: ConnectionsHandlerDependencies) => Promise<Response>]
> = [
  ["list", (d) => handleConnectionsOverview(get("/api/connections"), d)],
  [
    "search",
    (d) => handleConnectionsSearch(get("/api/connections/search?q=mi"), d),
  ],
  [
    "invite",
    (d) =>
      handleInvite(post("/api/connections/invites", { handle: "mira" }), d),
  ],
  [
    "accept",
    (d) =>
      handleAccept(post("/api/connections/accept", { requestId: INVITE }), d),
  ],
];

describe("who may ask the connections routes", () => {
  test("the two POSTs must come from Bench's own page; the two GETs needn't say where they come from, as a browser's own page's GET doesn't", async () => {
    // A check that takes a request for Bench's own only with Bench's
    // origin on it, as the server's does (same-origin.ts).
    const sameOrigin = (request: Request) =>
      request.headers.get("origin") === "http://localhost:3002";
    const from = (origin: string | null, path: string, body?: unknown) =>
      new Request(`http://localhost:3002${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(origin === null ? {} : { origin }),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    // A browser's GET of its own page's data carries no origin: answered.
    for (const origin of [null, "http://localhost:3002"]) {
      expect(
        (
          await handleConnectionsOverview(
            from(origin, "/api/connections"),
            deps({ sameOrigin })
          )
        ).status
      ).toBe(200);
      expect(
        (
          await handleConnectionsSearch(
            from(origin, "/api/connections/search?q=mi"),
            deps({ sameOrigin })
          )
        ).status
      ).toBe(200);
    }
    // A POST without Bench's origin, or with another: refused, and nothing done.
    asked = [];
    for (const origin of [null, "https://elsewhere.example"]) {
      expect(
        await refused(
          await handleInvite(
            from(origin, "/api/connections/invites", { handle: "mira" }),
            deps({ sameOrigin })
          )
        )
      ).toEqual([403, "forbidden"]);
      expect(
        await refused(
          await handleAccept(
            from(origin, "/api/connections/accept", { requestId: INVITE }),
            deps({ sameOrigin })
          )
        )
      ).toEqual([403, "forbidden"]);
    }
    expect(asked).toEqual([]);
    // With Bench's origin they go through.
    expect(
      (
        await handleInvite(
          from("http://localhost:3002", "/api/connections/invites", {
            handle: "mira",
          }),
          deps({ sameOrigin })
        )
      ).status
    ).toBe(200);
    expect(
      (
        await handleAccept(
          from("http://localhost:3002", "/api/connections/accept", {
            requestId: INVITE,
          }),
          deps({ sameOrigin })
        )
      ).status
    ).toBe(200);
  });

  test("every route refuses nobody, a member who hasn't finished signing up, one outside the network, and one over their limit: in that order, before anything is done", async () => {
    for (const [name, route] of ROUTES) {
      expect(
        await refused(await route(deps({ member: async () => null })))
      ).toEqual([401, "signed_out"]);
      expect(
        await refused(
          await route(
            deps({
              member: async () => ({ ...ME, setUp: false }),
              // Not asked: signing up comes first.
              isNetworkMember: async () => {
                throw new Error("asked too early");
              },
            })
          )
        )
      ).toEqual([403, "not_set_up"]);
      expect(
        await refused(await route(deps({ isNetworkMember: async () => false })))
      ).toEqual([403, "not_in_network"]);
      expect(await refused(await route(deps({ allow: () => false })))).toEqual([
        429,
        "rate_limited",
      ]);
      // Nothing was read, looked up, stored, mailed or opened.
      expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
      // And the limit that is asked is the route's own.
      asked = [];
      expect((await route(deps())).status).toBe(200);
      expect(asked[0]).toBe(`allow ${name}`);
      asked = [];
    }
    expect(errors).toEqual([]);
  });

  test("a network check that fails, or anything unexpected, answers 503 with a fixed line and no detail", async () => {
    for (const [name, route] of ROUTES) {
      const response = await route(
        deps({
          isNetworkMember: async () => {
            throw new Error("select failed: users.wallet_ciphertext=secret");
          },
        })
      );
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("secret");
      expect(errors.pop()).toBe(`[connections] ${name} failed`);
    }
  });
});

describe("bodies (the second review's H-14)", () => {
  test("an invite or an accept with a body over 16 KiB: 413, after the member and their limit, and nothing done", async () => {
    const padding = "x".repeat(17_000);
    for (const [what, response] of [
      [
        "invite",
        () =>
          handleInvite(
            post("/api/connections/invites", { handle: "mira", padding }),
            deps()
          ),
      ],
      [
        "accept",
        () =>
          handleAccept(
            post("/api/connections/accept", { requestId: INVITE, padding }),
            deps()
          ),
      ],
    ] as const) {
      asked = [];
      const answer = await response();
      expect([what, answer.status]).toEqual([what, 413]);
      expect(
        ((await answer.json()) as { error: { code: string } }).error.code
      ).toBe("too_large");
      expect(asked).toEqual([`allow ${what}`]);
    }
  });
});

describe("GET /api/connections", () => {
  test("the member's own lists, as many rows as the query asks for", async () => {
    const response = await handleConnectionsOverview(
      get("/api/connections?received=20&sent=30&connected=10"),
      deps()
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    // The lists, and when the server read them: what "3d ago" counts from.
    expect(await response.json()).toEqual({
      ...OVERVIEW,
      readAt: 1_762_900_123,
    });
    expect(asked).toEqual([
      "allow list",
      `overview ${ME.id} 1001 {"received":20,"sent":30,"connected":10}`,
    ]);
  });

  test("a size that isn't a small whole number is left to the default", async () => {
    await handleConnectionsOverview(
      get("/api/connections?received=-1&sent=1e9&connected=abc"),
      deps()
    );
    await handleConnectionsOverview(
      get("/api/connections?received=1.5&sent=999999"),
      deps()
    );
    expect(asked.filter((line) => line.startsWith("overview"))).toEqual([
      `overview ${ME.id} 1001 {"received":0,"sent":0,"connected":0}`,
      `overview ${ME.id} 1001 {"received":0,"sent":0,"connected":0}`,
    ]);
  });
});

describe("GET /api/connections/search", () => {
  test("X accounts for what was typed: handle, name, picture and followers, and no id", async () => {
    const response = await handleConnectionsSearch(
      get("/api/connections/search?q=%40Mi"),
      deps({
        search: async (query) => {
          asked.push(`search ${query}`);
          // Whatever else a lookup holds doesn't follow.
          return [
            { ...MIRA, onBench: true, email: "mira@example.com" },
          ] as never;
        },
      })
    );
    expect(await response.json()).toEqual({
      accounts: [
        {
          handle: "mira",
          name: "Mira",
          avatarUrl: "https://pbs.twimg.com/mira_200x200.jpg",
          followers: 12,
        },
      ],
    });
    expect(asked).toEqual(["allow search", "search Mi"]);
  });

  test("fewer than two characters find nothing and ask nothing; too many are refused", async () => {
    for (const q of ["", "m", "%40m", "%20%20"]) {
      const response = await handleConnectionsSearch(
        get(`/api/connections/search?q=${q}`),
        deps()
      );
      expect(await response.json()).toEqual({ accounts: [] });
    }
    expect(
      await refused(
        await handleConnectionsSearch(
          get(`/api/connections/search?q=${"x".repeat(51)}`),
          deps()
        )
      )
    ).toEqual([400, "bad_request"]);
    expect(asked.some((line) => line.startsWith("search"))).toBe(false);
  });

  test("a search that failed says so", async () => {
    expect(
      await refused(
        await handleConnectionsSearch(
          get("/api/connections/search?q=mira"),
          deps({ search: async () => null })
        )
      )
    ).toEqual([503, "x_unavailable"]);
  });

  test("with exact=1: the account that holds the typed handle, by a lookup and not a search, and no id", async () => {
    const response = await handleConnectionsSearch(
      get("/api/connections/search?q=%40Mira&exact=1"),
      deps()
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      accounts: [
        {
          handle: "mira",
          name: "Mira",
          avatarUrl: "https://pbs.twimg.com/mira_200x200.jpg",
          followers: 12,
        },
      ],
    });
    expect(asked).toEqual(["allow search", "lookUp mira"]);
  });

  test("with exact=1: nothing where nobody holds the handle, and nothing asked for what isn't one", async () => {
    const none = await handleConnectionsSearch(
      get("/api/connections/search?q=mira&exact=1"),
      deps({ lookUp: async () => ({ kind: "none" }) })
    );
    expect(await none.json()).toEqual({ accounts: [] });
    for (const q of ["m", "mi%20ra", "mira.k", "a_handle_of_16ch"]) {
      const response = await handleConnectionsSearch(
        get(`/api/connections/search?q=${q}&exact=1`),
        deps()
      );
      expect(await response.json()).toEqual({ accounts: [] });
    }
    expect(asked.some((line) => line.startsWith("lookUp"))).toBe(false);
  });

  test("with exact=1: a lookup that failed or was told to wait says so", async () => {
    for (const kind of ["busy", "unavailable"] as const)
      expect(
        await refused(
          await handleConnectionsSearch(
            get("/api/connections/search?q=mira&exact=1"),
            deps({ lookUp: async () => ({ kind }) })
          )
        )
      ).toEqual([503, "x_unavailable"]);
  });
});

describe("POST /api/connections/invites", () => {
  test("the invite goes to the account the lookup gives: its id comes from there and from nowhere else", async () => {
    const response = await handleInvite(
      post("/api/connections/invites", { handle: " @Mira " }),
      deps()
    );
    expect(response.status).toBe(200);
    // The answer names the handle, and nothing of the account or the invite.
    expect(await response.json()).toEqual({ handle: "mira" });
    expect(asked).toEqual([
      "allow invite",
      `invitesLeft ${ME.id}`,
      "lookUp mira",
      `sendInvite ${ME.id} {"id":"2002","handle":"mira","name":"Mira","avatarUrl":"https://pbs.twimg.com/mira_200x200.jpg"}`,
    ]);
  });

  test("a member past the day's limit is refused before any lookup: no X account is asked for", async () => {
    const limit = new InviteError(
      "daily_limit",
      429,
      "You can send up to 20 invites a day. Try again tomorrow."
    );
    const response = await handleInvite(
      post("/api/connections/invites", { handle: "mira" }),
      deps({
        assertInvitesLeft: async (memberId) => {
          asked.push(`invitesLeft ${memberId}`);
          throw limit;
        },
      })
    );
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { code: "daily_limit", message: limit.message },
    });
    expect(asked).toEqual(["allow invite", `invitesLeft ${ME.id}`]);
    expect(errors).toEqual(["[connections] invite refused: daily_limit"]);
  });

  test("what can't be a handle is refused before the day is counted", async () => {
    await handleInvite(
      post("/api/connections/invites", { handle: "has space" }),
      deps()
    );
    expect(asked).toEqual(["allow invite"]);
  });

  test("a body that isn't a handle and nothing else is refused before any lookup", async () => {
    for (const body of [
      "not json",
      {},
      { handle: "" },
      { handle: 5 },
      { handle: "mira", id: "9999" },
      { handle: "mira", xUserId: "9999" },
      { handle: "has space" },
      { handle: "sixteen_chars_xx" },
      { handle: "dot.dot" },
      { handle: "x".repeat(65) },
      null,
      ["mira"],
    ])
      expect(
        await refused(
          await handleInvite(post("/api/connections/invites", body), deps())
        )
      ).toEqual([400, "bad_request"]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
  });

  test("no such account, X busy, X unreachable: said, and nothing is stored", async () => {
    const cases: Array<[XLookup, [number, ConnectionsErrorCode]]> = [
      [{ kind: "none" }, [404, "no_such_account"]],
      [{ kind: "busy" }, [429, "x_busy"]],
      [{ kind: "unavailable" }, [503, "x_unavailable"]],
    ];
    for (const [lookup, expected] of cases)
      expect(
        await refused(
          await handleInvite(
            post("/api/connections/invites", { handle: "mira" }),
            deps({ lookUp: async () => lookup })
          )
        )
      ).toEqual(expected);
    expect(asked.some((line) => line.startsWith("sendInvite"))).toBe(false);
  });

  test("a member with a confirmed email is mailed that an invitation waits; nobody else is", async () => {
    await handleInvite(
      post("/api/connections/invites", { handle: "mira" }),
      deps({
        sendInvite: async () => ({
          requestId: INVITE,
          mailTo: "mira@example.com",
        }),
      })
    );
    expect(asked).toContain("mail mira@example.com");
    asked = [];
    const response = await handleInvite(
      post("/api/connections/invites", { handle: "mira" }),
      deps()
    );
    expect(asked.some((line) => line.startsWith("mail"))).toBe(false);
    // Whether a mail went out, which says whether the account is a member, is not in the answer.
    expect(await response.text()).not.toContain("mail");
  });

  test("why an invite wasn't sent: the refusal's own code and sentence, and a fixed log line", async () => {
    const cases: Array<[InviteError, number]> = [
      [new InviteError("self", 400, "You can't invite yourself"), 400],
      [
        new InviteError(
          "already_connected",
          409,
          "You are already connected with @mira"
        ),
        409,
      ],
      [
        new InviteError(
          "already_invited",
          409,
          "You have already invited @mira"
        ),
        409,
      ],
      [
        new InviteError(
          "they_invited_you",
          409,
          "@mira has already invited you."
        ),
        409,
      ],
      [
        new InviteError(
          "daily_limit",
          429,
          "You can send up to 20 invites a day."
        ),
        429,
      ],
    ];
    for (const [error, status] of cases) {
      const response = await handleInvite(
        post("/api/connections/invites", { handle: "mira" }),
        deps({
          sendInvite: async () => {
            throw error;
          },
        })
      );
      expect(response.status).toBe(status);
      expect(await response.json()).toEqual({
        error: { code: error.code, message: error.message },
      });
      expect(errors.pop()).toBe(`[connections] invite refused: ${error.code}`);
    }
    expect(asked.some((line) => line.startsWith("mail"))).toBe(false);
  });
});

describe("POST /api/connections/accept", () => {
  test("accepts the invite, answers at once, and has both tokens opened afterwards", async () => {
    const response = await handleAccept(
      post("/api/connections/accept", { requestId: INVITE }),
      deps()
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(asked).toEqual([
      "allow accept",
      `acceptInvite ${ME.id} ${INVITE}`,
      `openTokens ${ME.id} ${OTHER}`,
    ]);
  });

  test("a body that isn't an invite's id and nothing else is refused", async () => {
    for (const body of [
      "not json",
      {},
      { requestId: "" },
      { requestId: 7 },
      { requestId: INVITE, as: OTHER },
      { requestId: "x".repeat(65) },
      null,
    ])
      expect(
        await refused(
          await handleAccept(post("/api/connections/accept", body), deps())
        )
      ).toEqual([400, "bad_request"]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
  });

  test("an invite that is no longer available opens nothing", async () => {
    expect(
      await refused(
        await handleAccept(
          post("/api/connections/accept", { requestId: INVITE }),
          deps({
            acceptInvite: async () => {
              throw new InviteError(
                "not_found",
                404,
                "This invite is no longer available"
              );
            },
          })
        )
      )
    ).toEqual([404, "not_found"]);
    expect(asked.some((line) => line.startsWith("openTokens"))).toBe(false);
    expect(errors).toEqual(["[connections] accept refused: not_found"]);
  });
});
