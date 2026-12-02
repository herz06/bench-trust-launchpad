import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { KnownPerson, Relation } from "../identity/types";
import {
  fetchMyPeople,
  fetchPublicPeople,
  PeopleRequestError,
} from "../people/client";
import type { MyPeoplePayload, PublicPeoplePayload } from "../people/types";
import {
  handleMyPeople,
  handlePublicPeople,
  PUBLIC_PEOPLE_MAX_AGE_SECONDS,
  readPublicConnections,
  readPublicPeople,
  type MyPeopleDependencies,
} from "./people-handlers";
import type { TokenOwners } from "./token-directory";

/** What the handlers wrote to the error log. */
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
        throw new Error(`The handlers wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: a fixed line, which names nobody.
  for (const line of errors)
    expect(line).toMatch(/^\[people\] (public|mine) failed$/);
});

/** A member's internal id: never in an answer. */
const id = (name: string) => `id-of-${name}`;

function person(
  name: string,
  tokenNumber: number,
  relation: Relation
): KnownPerson {
  return {
    tokenNumber,
    xHandle: name,
    benchHandle: `${name}.bench`,
    name: `${name[0].toUpperCase()}${name.slice(1)}`,
    avatarUrl: `https://pbs.twimg.com/profile_images/${tokenNumber}/a.jpg`,
    relation,
  };
}

/** A member's row, as a careless dependency might hand it on: with everything in it. */
function wholeRow(name: string, tokenNumber: number, relation: Relation) {
  return {
    ...person(name, tokenNumber, relation),
    id: id(name),
    xUserId: `x-account-of-${name}`,
    email: `${name}@example.com`,
    wallet: `wallet-of-${name}`,
    walletCiphertext: `ciphertext-of-${name}`,
    walletLookupHash: `hash-of-${name}`,
  } as KnownPerson;
}

const SECRETS = [
  "id-of-",
  "x-account-of-",
  "@example.com",
  "wallet-of-",
  "ciphertext-of-",
  "hash-of-",
];

/** The live tokens' owners: TT 7 is lena's (pulled), TT 12 mira's, TT 31 otto's; TT 9's owner isn't confirmed. */
const OWNERS: TokenOwners = {
  members: new Map([
    [7, id("lena")],
    [12, id("mira")],
    [31, id("otto")],
  ]),
  pulled: new Set([id("lena")]),
  unconfirmed: new Set([9]),
};

async function errorOf(response: Response) {
  return (await response.json()) as {
    error: { code: string; message: string };
  };
}

describe("the profiles everyone may see", () => {
  test("the published and the pulled, by token number, given who has pulled", async () => {
    const asked: ReadonlySet<string>[] = [];
    const people = await readPublicPeople({
      owners: async () => OWNERS,
      publicPeople: async (pulled) => {
        asked.push(pulled);
        return [person("mira", 12, "published"), person("lena", 7, "pulled")];
      },
    });
    expect(people).toEqual([
      person("lena", 7, "pulled"),
      person("mira", 12, "published"),
    ]);
    // Who has pulled comes from the chain, through the directory.
    expect(asked).toEqual([new Set([id("lena")])]);
  });

  test("nobody is named for a token number that isn't theirs on the chain", async () => {
    // In the database kiko has number 9 and a published profile. On the
    // chain TT 9 belongs to a wallet that isn't kiko's.
    const people = await readPublicPeople({
      owners: async () => OWNERS,
      publicPeople: async () => [
        person("kiko", 9, "published"),
        person("lena", 7, "pulled"),
      ],
    });
    expect(people).toEqual([person("lena", 7, "pulled")]);
  });

  test("a published member whose token isn't live is listed: there is no token of theirs to mistake", async () => {
    const people = await readPublicPeople({
      owners: async () => OWNERS,
      publicPeople: async () => [person("nora", 44, "published")],
    });
    expect(people).toEqual([person("nora", 44, "published")]);
  });

  test("only public profiles: whoever else a dependency hands over is left out", async () => {
    const people = await readPublicPeople({
      owners: async () => OWNERS,
      publicPeople: async () => [
        person("lena", 7, "pulled"),
        person("mira", 12, "connection"),
        // A relation from before 2026-11-27, when an invite showed its sender's token.
        person("otto", 31, "invited_you" as Relation),
        person("nora", 44, "self"),
        person("kai", 45, "friend" as Relation),
      ],
    });
    expect(people).toEqual([person("lena", 7, "pulled")]);
  });

  test("without the tokens' owners there is no list: one without the pulled would pass for the whole", async () => {
    let asked = 0;
    await expect(
      readPublicPeople({
        owners: async () => null,
        publicPeople: async () => {
          asked += 1;
          return [];
        },
      })
    ).rejects.toThrow("The tokens' owners can't be told");
    expect(asked).toBe(0);
  });

  test("which public profiles a live token's owner is connected with: by its number, lowest first, from the listed profiles alone", async () => {
    const asked: {
      publicIds: readonly string[];
      ownerIds: readonly string[];
    }[] = [];
    const connected = await readPublicConnections(
      // lena (TT 7) and mira (TT 12) are public; nora (TT 44) has no live token.
      [
        person("lena", 7, "pulled"),
        person("mira", 12, "published"),
        person("nora", 44, "published"),
      ],
      {
        owners: async () => OWNERS,
        publicConnections: async (publicIds, ownerIds) => {
          asked.push({ publicIds, ownerIds });
          return new Map([
            [id("otto"), [12, 7, 7]],
            [id("mira"), [7]],
            // Someone not listed: kiko's TT 9 isn't confirmed as theirs.
            [id("lena"), [9]],
            // No live token of theirs.
            [id("nora"), [7]],
          ]);
        },
      }
    );
    expect(connected).toEqual({ "31": [7, 12], "12": [7] });
    // Asked for the listed profiles with a live token, and for every owner.
    expect(asked).toEqual([
      {
        publicIds: [id("lena"), id("mira")],
        ownerIds: [id("lena"), id("mira"), id("otto")],
      },
    ]);
  });

  test("which public profiles: none to ask for without the tokens' owners", async () => {
    let asked = 0;
    await expect(
      readPublicConnections([person("lena", 7, "pulled")], {
        owners: async () => null,
        publicConnections: async () => {
          asked += 1;
          return new Map();
        },
      })
    ).rejects.toThrow("The tokens' owners can't be told");
    expect(asked).toBe(0);
  });

  test("each person is written out field by field", async () => {
    const people = await readPublicPeople({
      owners: async () => OWNERS,
      publicPeople: async () => [wholeRow("lena", 7, "pulled")],
    });
    expect(people).toEqual([person("lena", 7, "pulled")]);
    for (const secret of SECRETS)
      expect(JSON.stringify(people)).not.toContain(secret);
  });
});

describe("GET /api/market/people", () => {
  test("the public profiles, for anyone", async () => {
    const response = await handlePublicPeople({
      people: async () => [
        person("lena", 7, "pulled"),
        person("mira", 12, "published"),
      ],
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      people: [person("lena", 7, "pulled"), person("mira", 12, "published")],
      connected: {},
    });
    expect(errors).toEqual([]);
  });

  test("a browser or a CDN may keep the answer as long as the server keeps it: 15 seconds", async () => {
    expect(PUBLIC_PEOPLE_MAX_AGE_SECONDS).toBe(15);
    const response = await handlePublicPeople({ people: async () => [] });
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=15, s-maxage=15"
    );
    expect(await response.json()).toEqual({ people: [], connected: {} });
  });

  test("an answer holds a person's six fields and nothing else of a member", async () => {
    const response = await handlePublicPeople({
      people: async () => [wholeRow("lena", 7, "pulled")],
    });
    const text = await response.text();
    const body = JSON.parse(text) as PublicPeoplePayload;
    expect(Object.keys(body)).toEqual(["people", "connected"]);
    expect(Object.keys(body.people[0]).sort()).toEqual([
      "avatarUrl",
      "benchHandle",
      "name",
      "relation",
      "tokenNumber",
      "xHandle",
    ]);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  test("only public profiles are sent, whatever the server kept", async () => {
    const response = await handlePublicPeople({
      people: async () => [
        person("lena", 7, "pulled"),
        person("mira", 12, "connection"),
        person("nora", 44, "self"),
      ],
    });
    expect(await response.json()).toEqual({
      people: [person("lena", 7, "pulled")],
      connected: {},
    });
  });

  test("which public profiles each live token's owner is connected with: only people in the same answer, by token number", async () => {
    const response = await handlePublicPeople({
      people: async () => [
        person("lena", 7, "pulled"),
        person("mira", 12, "published"),
        person("nora", 44, "self"),
      ],
      connected: async () => ({
        "31": [7, 12],
        // nora isn't in the answer: not named here either.
        "12": [7, 44],
        "7": [44],
        // Not a token number.
        "-1": [7],
        "1e3": [7],
      }),
    });
    expect(await response.json()).toEqual({
      people: [person("lena", 7, "pulled"), person("mira", 12, "published")],
      connected: { "31": [7, 12], "12": [7] },
    });
  });

  test("without the connections, the profiles still go: they only add pictures", async () => {
    const failing: Array<
      () => Promise<Readonly<Record<string, readonly number[]>> | null>
    > = [
      async () => null,
      () => Promise.reject(new Error("connect ECONNREFUSED database-secret")),
      () => {
        throw new Error("DATABASE_URL");
      },
    ];
    for (const connected of failing) {
      const response = await handlePublicPeople({
        people: async () => [person("lena", 7, "pulled")],
        connected,
      });
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        people: [person("lena", 7, "pulled")],
        connected: {},
      });
      expect(text).not.toContain("database-secret");
    }
    expect(errors).toEqual([]);
  });

  test("without a list: 503 unavailable, and nothing is kept", async () => {
    const failing: Array<() => Promise<readonly KnownPerson[] | null>> = [
      async () => null,
      () => Promise.reject(new Error("connect ECONNREFUSED database-secret")),
      () => {
        throw new Error("DATABASE_URL");
      },
    ];
    for (const people of failing) {
      const response = await handlePublicPeople({ people });
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        error: {
          code: "unavailable",
          message: "Profiles aren't available right now",
        },
      });
      expect(text).not.toContain("database-secret");
    }
    // A list the server couldn't read is logged where it is read; only what
    // was thrown at the handler is logged here, as a fixed line.
    expect(errors).toEqual([
      "[people] public failed",
      "[people] public failed",
    ]);
  });
});

describe("GET /api/me/people", () => {
  /** vera, TT 20: connected to anton (TT 21) and berta (TT 22); otto (TT 31) invited her, which shows her nothing of his token (decided 2026-11-27). */
  const VERA = {
    id: id("vera"),
    xUserId: "x-account-of-vera",
    tokenNumber: 20,
  };
  let user: typeof VERA | null;
  let owners: TokenOwners | null;
  let known: KnownPerson[];
  /** By owner's id: the token numbers of vera's connections connected to them. */
  let shared: Map<string, number[]>;
  let allowed: boolean;
  let asked: {
    knownPeople: Array<{
      viewer: { id: string; xUserId: string };
      pulled: ReadonlySet<string>;
    }>;
    sharedConnections: Array<{ viewerId: string; ownerIds: string[] }>;
    allow: string[];
    owners: number;
  };

  function deps(
    overrides: Partial<MyPeopleDependencies> = {}
  ): MyPeopleDependencies {
    return {
      sessionUser: async () => user,
      allow: (memberId) => {
        asked.allow.push(memberId);
        return allowed;
      },
      owners: async () => {
        asked.owners += 1;
        return owners;
      },
      knownPeople: async (viewer, pulled) => {
        asked.knownPeople.push({ viewer, pulled });
        return known;
      },
      sharedConnections: async (viewerId, ownerIds) => {
        asked.sharedConnections.push({ viewerId, ownerIds: [...ownerIds] });
        return shared;
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    user = VERA;
    owners = OWNERS;
    known = [
      person("vera", 20, "self"),
      person("berta", 22, "connection"),
      person("anton", 21, "connection"),
    ];
    shared = new Map([
      // lena's TT 7: anton and berta know her.
      [id("lena"), [22, 21]],
      // mira's TT 12: anton does.
      [id("mira"), [21]],
    ]);
    allowed = true;
    asked = { knownPeople: [], sharedConnections: [], allow: [], owners: 0 };
  });

  test("the member and their connections; and which connections know each token's owner", async () => {
    const response = await handleMyPeople(deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      viewer: 20,
      people: [
        person("vera", 20, "self"),
        person("anton", 21, "connection"),
        person("berta", 22, "connection"),
      ],
      // By token number, the connections' numbers lowest first. TT 31 has
      // none and is left out.
      mutual: { "7": [21, 22], "12": [21] },
    });
    // Asked as the session's member, about the confirmed owners, with the
    // chain's word on who has pulled.
    expect(asked.knownPeople).toEqual([
      {
        viewer: { id: id("vera"), xUserId: "x-account-of-vera" },
        pulled: new Set([id("lena")]),
      },
    ]);
    expect(asked.sharedConnections).toEqual([
      { viewerId: id("vera"), ownerIds: [id("lena"), id("mira"), id("otto")] },
    ]);
    expect(asked.allow).toEqual([id("vera")]);
    expect(errors).toEqual([]);
  });

  test("every answer is the member's own: private, and kept by nobody", async () => {
    const answers = [
      await handleMyPeople(deps()),
      await handleMyPeople(deps({ sessionUser: async () => null })),
      await handleMyPeople(deps({ allow: () => false })),
      await handleMyPeople(deps({ owners: async () => null })),
      await handleMyPeople(
        deps({
          knownPeople: () => Promise.reject(new Error("database-secret")),
        })
      ),
      await handleMyPeople(
        deps({
          sessionUser: () => Promise.reject(new Error("database-secret")),
        })
      ),
    ];
    expect(answers.map((response) => response.status)).toEqual([
      200, 401, 429, 503, 503, 503,
    ]);
    for (const response of answers) {
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).not.toContain("database-secret");
    }
  });

  test("nobody signed in: 401 signed_out, and nothing is read", async () => {
    user = null;
    const response = await handleMyPeople(deps());
    expect(response.status).toBe(401);
    expect(await errorOf(response)).toEqual({
      error: { code: "signed_out", message: "Not signed in" },
    });
    expect(asked).toEqual({
      knownPeople: [],
      sharedConnections: [],
      allow: [],
      owners: 0,
    });
    expect(errors).toEqual([]);
  });

  test("too many requests: 429 rate_limited, per member, and nothing is read", async () => {
    allowed = false;
    const response = await handleMyPeople(deps());
    expect(response.status).toBe(429);
    expect(await errorOf(response)).toEqual({
      error: {
        code: "rate_limited",
        message: "Too many requests. Try again in a minute.",
      },
    });
    expect(asked.allow).toEqual([id("vera")]);
    expect(asked.knownPeople).toEqual([]);
    expect(asked.sharedConnections).toEqual([]);
    expect(asked.owners).toBe(0);
  });

  test("without the tokens' owners: 503 unavailable, and nobody is read", async () => {
    owners = null;
    const response = await handleMyPeople(deps());
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toEqual({
      error: {
        code: "unavailable",
        message: "Your connections aren't available right now",
      },
    });
    expect(asked.knownPeople).toEqual([]);
    expect(asked.sharedConnections).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a read that fails: 503, a fixed line in the log, and nothing of the error", async () => {
    const failing: Array<Partial<MyPeopleDependencies>> = [
      { sessionUser: () => Promise.reject(new Error("database-secret")) },
      { owners: () => Promise.reject(new Error("database-secret")) },
      { knownPeople: () => Promise.reject(new Error("database-secret")) },
      { sharedConnections: () => Promise.reject(new Error("database-secret")) },
      {
        allow: () => {
          throw new Error("database-secret");
        },
      },
    ];
    for (const overrides of failing) {
      const response = await handleMyPeople(deps(overrides));
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(text).not.toContain("database-secret");
      expect(JSON.parse(text).error.code).toBe("unavailable");
    }
    expect(errors).toEqual(failing.map(() => "[people] mine failed"));
  });

  test("nobody is named for a token number that isn't theirs on the chain, the member included", async () => {
    // TT 21 and TT 20 are live, and their owners aren't anton and vera.
    owners = { ...OWNERS, unconfirmed: new Set([9, 21, 20]) };
    const body = (await (
      await handleMyPeople(deps())
    ).json()) as MyPeoplePayload;
    expect(body.people).toEqual([person("berta", 22, "connection")]);
    // And anton isn't named among a token's connections either.
    expect(body.mutual).toEqual({ "7": [22] });
    // The answer is still for vera.
    expect(body.viewer).toBe(20);
  });

  test("only the member's own people: a public profile a dependency hands over is left out", async () => {
    known = [
      ...known,
      person("lena", 7, "pulled"),
      person("mira", 12, "published"),
      person("kai", 45, "friend" as Relation),
    ];
    const body = (await (
      await handleMyPeople(deps())
    ).json()) as MyPeoplePayload;
    expect(body.people.map((one) => one.tokenNumber)).toEqual([20, 21, 22]);
  });

  test("an invite's sender is none of the member's people, even where a dependency hands them over as one", async () => {
    // The relation an invite gave until 2026-11-27: it named the sender's token.
    known = [...known, person("otto", 31, "invited_you" as Relation)];
    const body = (await (
      await handleMyPeople(deps())
    ).json()) as MyPeoplePayload;
    expect(body.people.map((one) => one.xHandle)).not.toContain("otto");
    expect(body.people.map((one) => one.tokenNumber)).toEqual([20, 21, 22]);
  });

  test("a token's connections are only named if the same answer holds them as the member's connections", async () => {
    shared = new Map([
      // 31 invited vera and is no connection; 20 is vera; 99 is nobody the
      // answer holds; 21 twice.
      [id("lena"), [31, 20, 99, 21, 21]],
      // An owner the directory doesn't know: no token to file it under.
      [id("stranger"), [21, 22]],
    ]);
    const body = (await (
      await handleMyPeople(deps())
    ).json()) as MyPeoplePayload;
    expect(body.mutual).toEqual({ "7": [21] });
  });

  test("the member's own token lists their connections: each is connected to them", async () => {
    owners = {
      members: new Map([
        [20, id("vera")],
        [7, id("lena")],
      ]),
      pulled: new Set(),
      unconfirmed: new Set(),
    };
    shared = new Map([[id("vera"), [21, 22]]]);
    const body = (await (
      await handleMyPeople(deps())
    ).json()) as MyPeoplePayload;
    expect(body.mutual).toEqual({ "20": [21, 22] });
  });

  test("a member with nobody: themselves, and no token's connections", async () => {
    known = [person("vera", 20, "self")];
    shared = new Map();
    expect(await (await handleMyPeople(deps())).json()).toEqual({
      viewer: 20,
      people: [person("vera", 20, "self")],
      mutual: {},
    });
  });

  test("an answer holds token numbers and people's six fields: no id, wallet, email or X account id", async () => {
    known = [
      wholeRow("vera", 20, "self"),
      wholeRow("anton", 21, "connection"),
      wholeRow("berta", 22, "connection"),
    ];
    const response = await handleMyPeople(deps());
    const text = await response.text();
    const body = JSON.parse(text) as MyPeoplePayload;
    expect(Object.keys(body).sort()).toEqual(["mutual", "people", "viewer"]);
    for (const one of body.people)
      expect(Object.keys(one).sort()).toEqual([
        "avatarUrl",
        "benchHandle",
        "name",
        "relation",
        "tokenNumber",
        "xHandle",
      ]);
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  describe("the browser's helpers against these handlers", () => {
    test("the public profiles and the member's own people, as the page's types say", async () => {
      const everyone = await fetchPublicPeople({
        fetch: async (path) => {
          expect(path).toBe("/api/market/people");
          return handlePublicPeople({
            people: async () => [person("lena", 7, "pulled")],
            connected: async () => ({ "12": [7] }),
          });
        },
      });
      expect(everyone).toEqual({
        people: [person("lena", 7, "pulled")],
        connected: { "12": [7] },
      });

      const mine = await fetchMyPeople({
        fetch: async (path, init) => {
          expect(path).toBe("/api/me/people");
          expect(init).toEqual({ cache: "no-store" });
          return handleMyPeople(deps());
        },
      });
      expect(mine?.viewer).toBe(20);
      expect(mine?.mutual).toEqual({ "7": [21, 22], "12": [21] });
    });

    test("signed out is no error for the page: nobody's people", async () => {
      user = null;
      expect(
        await fetchMyPeople({ fetch: async () => handleMyPeople(deps()) })
      ).toBeNull();
    });

    test("a refusal reaches the page as the helper's error, with the status", async () => {
      allowed = false;
      const limited = await fetchMyPeople({
        fetch: async () => handleMyPeople(deps()),
      }).catch((caught: unknown) => caught);
      expect(limited).toBeInstanceOf(PeopleRequestError);
      expect(limited).toMatchObject({ status: 429 });

      const unavailable = await fetchPublicPeople({
        fetch: async () => handlePublicPeople({ people: async () => null }),
      }).catch((caught: unknown) => caught);
      expect(unavailable).toBeInstanceOf(PeopleRequestError);
      expect(unavailable).toMatchObject({ status: 503 });
    });
  });
});
