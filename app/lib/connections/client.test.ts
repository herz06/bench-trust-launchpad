import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../trusted-sale/client";
import {
  acceptInvite,
  ConnectionsRequestError,
  fetchConnections,
  findXAccount,
  searchXAccounts,
  sendInvite,
} from "./client";
import type { ConnectionsOverviewPayload } from "./types";

type Call = { path: string; init: RequestInit };

/** Bench's server, as far as the helpers ask it: every call is noted and answered by `answer`. */
function bench(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const call = { path, init: init ?? {} };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as ConnectionsRequestError
  );

const OVERVIEW: ConnectionsOverviewPayload = {
  readAt: 1_762_900_123,
  totals: { received: 1, sent: 0, connected: 0 },
  received: [
    {
      requestId: "33333333-3333-4333-8333-333333333333",
      at: 1_762_800_000,
      from: {
        xHandle: "herz0g",
        name: "Herzog",
        avatarUrl: null,
      },
    },
  ],
  sent: [],
  connected: [],
};

describe("the member's lists", () => {
  test("one GET with how many rows of each list are wanted, never from a copy", async () => {
    const server = bench(() => json(OVERVIEW));
    expect(
      await fetchConnections({ received: 10, sent: 20, connected: 30 }, server)
    ).toEqual(OVERVIEW);
    expect(server.calls).toEqual([
      {
        path: "/api/connections?received=10&sent=20&connected=30",
        init: { method: "GET", cache: "no-store" },
      },
    ]);
  });

  test("a refusal is told with the server's code and its sentence", async () => {
    const server = bench(() =>
      json(
        {
          error: {
            code: "not_in_network",
            message: "The network is invite-only: you need an invitation first",
          },
        },
        403
      )
    );
    const refused = await failure(
      fetchConnections({ received: 10, sent: 10, connected: 10 }, server)
    );
    expect(refused).toBeInstanceOf(ConnectionsRequestError);
    expect([refused.code, refused.status, refused.message]).toEqual([
      "not_in_network",
      403,
      "The network is invite-only: you need an invitation first",
    ]);
  });

  test("no answer, or one that can't be read, is a failed request: never an empty list", async () => {
    const unreachable = await failure(
      fetchConnections(
        { received: 10, sent: 10, connected: 10 },
        {
          fetch: async () => {
            throw new TypeError("fetch failed");
          },
        }
      )
    );
    expect([unreachable.code, unreachable.status]).toEqual([
      "request_failed",
      0,
    ]);
    for (const answer of [
      new Response("<html>", { status: 200 }),
      json(null),
      json("lists"),
    ]) {
      const unreadable = await failure(
        fetchConnections(
          { received: 10, sent: 10, connected: 10 },
          bench(() => answer)
        )
      );
      expect(unreadable.code).toBe("request_failed");
    }
    // An error page without Bench's own words: the status is what is told.
    const plain = await failure(
      fetchConnections(
        { received: 10, sent: 10, connected: 10 },
        bench(() => new Response("Bad gateway", { status: 502 }))
      )
    );
    expect([plain.code, plain.status, plain.message]).toEqual([
      "request_failed",
      502,
      "Bench answered 502",
    ]);
  });
});

describe("suggestions while a handle is typed", () => {
  test("what was typed, without its '@', as one parameter", async () => {
    const accounts = [
      {
        handle: "lena",
        name: "Lena & Co",
        avatarUrl: null,
        followers: 12,
      },
    ];
    const server = bench(() => json({ accounts }));
    expect(await searchXAccounts(" @Lena & Co ", server)).toEqual(accounts);
    expect(server.calls.map((call) => call.path)).toEqual([
      "/api/connections/search?q=Lena+%26+Co",
    ]);
    expect(server.calls[0].init.method).toBe("GET");
  });

  test("fewer than two characters ask nobody", async () => {
    const server = bench(() => json({ accounts: [] }));
    for (const typed of ["", " ", "@", "l", " @l "])
      expect(await searchXAccounts(typed, server)).toEqual([]);
    expect(server.calls).toEqual([]);
  });

  test("an answer without a list is no suggestion; a refusal is told", async () => {
    expect(
      await searchXAccounts(
        "lena",
        bench(() => json({}))
      )
    ).toEqual([]);
    const refused = await failure(
      searchXAccounts(
        "lena",
        bench(() =>
          json({ error: { code: "x_unavailable", message: "Not now" } }, 503)
        )
      )
    );
    expect([refused.code, refused.status]).toEqual(["x_unavailable", 503]);
  });
});

describe("the account that holds the typed handle", () => {
  test("the handle as X writes it, asked for with exact=1; the first account is the one", async () => {
    const lena = {
      handle: "lena",
      name: "Lena",
      avatarUrl: null,
      followers: 3,
    };
    const server = bench(() => json({ accounts: [lena] }));
    expect(await findXAccount(" @Lena ", server)).toEqual(lena);
    expect(server.calls.map((call) => call.path)).toEqual([
      "/api/connections/search?q=lena&exact=1",
    ]);
    expect(server.calls[0].init.method).toBe("GET");
  });

  test("nobody, or no list: null", async () => {
    expect(
      await findXAccount(
        "lena",
        bench(() => json({ accounts: [] }))
      )
    ).toBeNull();
    expect(
      await findXAccount(
        "lena",
        bench(() => json({}))
      )
    ).toBeNull();
  });

  test("what isn't a handle of two characters or more asks nobody", async () => {
    const server = bench(() => json({ accounts: [] }));
    for (const typed of ["", "l", "@l", "lena k", "lena.k", "a_handle_of_16ch"])
      expect(await findXAccount(typed, server)).toBeNull();
    expect(server.calls).toEqual([]);
  });
});

describe("an invite and an accept", () => {
  test("an invite sends the handle and nothing else: which account it reaches is the server's lookup", async () => {
    const server = bench(() => json({ handle: "lena" }));
    expect(await sendInvite("lena", server)).toEqual({ handle: "lena" });
    expect(server.calls).toEqual([
      {
        path: "/api/connections/invites",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ handle: "lena" }),
        },
      },
    ]);
  });

  test("an accept names the invite and nothing else", async () => {
    const server = bench(() => json({ ok: true }));
    expect(
      await acceptInvite("33333333-3333-4333-8333-333333333333", server)
    ).toEqual({ ok: true });
    expect(server.calls).toEqual([
      {
        path: "/api/connections/accept",
        init: {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            requestId: "33333333-3333-4333-8333-333333333333",
          }),
        },
      },
    ]);
  });

  test("why an invite wasn't sent is the server's code: the page goes by it, not by the sentence", async () => {
    for (const code of [
      "already_connected",
      "already_invited",
      "they_invited_you",
      "daily_limit",
      "no_such_account",
    ] as const) {
      const refused = await failure(
        sendInvite(
          "lena",
          bench(() =>
            json({ error: { code, message: `Refused: ${code}` } }, 409)
          )
        )
      );
      expect([refused.code, refused.message]).toEqual([
        code,
        `Refused: ${code}`,
      ]);
    }
  });
});
