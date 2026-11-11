import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  CONNECTION_COUNTS_REFRESH_MS,
  CONNECTION_COUNTS_RETRY_MS,
  createTokenDirectory,
  DIRECTORY_READ_TIMEOUT_MS,
  OWNERS_REFRESH_MS,
  type ListedToken,
  type SeenToken,
} from "./token-directory";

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
  // Whatever a test did: every line is a code. None names a member, a
  // wallet or a token.
  for (const line of errors)
    expect(line).toMatch(/^\[market\] (owners|connections): unreadable$/);
});

const wallet = (name: string) => `wallet-of-${name}`;
const mint = (number: number) => `mint-${number}`;
/** A member's internal id. */
const member = (name: string) => `id-of-${name}`;

/**
 * A directory over a small world a test changes as it goes: the members by
 * wallet, their connections, the tokens the chain lists and the ones a
 * snapshot shows, and a clock that only moves when a test moves it.
 */
function world() {
  const state = {
    time: 1_762_810_830_000,
    /** Bench's members: by wallet, their id and the token number in their row. */
    members: new Map<string, { id: string; tokenNumber: number }>(),
    /** How many connections each member has, by id. */
    connections: new Map<string, number>(),
    listed: [] as ListedToken[] | null,
    seen: [] as SeenToken[] | null,
    /** What each lookup of owners was asked about. */
    lookups: [] as string[][],
    /** What each read of counts was asked about. */
    counted: [] as string[][],
    membersFail: false,
    countsFail: false,
    /** A read that never comes back. */
    membersHang: false,
  };

  /** A member with a live token: `number` on the chain, `rowNumber` in their row. */
  function live(
    name: string,
    number: number,
    more: { pulls?: number; rowNumber?: number; connections?: number } = {}
  ) {
    state.members.set(wallet(name), {
      id: member(name),
      tokenNumber: more.rowNumber ?? number,
    });
    state.connections.set(member(name), more.connections ?? 0);
    state.listed!.push({ number, mint: mint(number), owner: wallet(name) });
    state.seen!.push({ number, mint: mint(number), pulls: more.pulls ?? 0 });
  }

  const directory = createTokenDirectory({
    snapshot: async () => (state.seen ? { tokens: state.seen } : null),
    liveTokens: async () => state.listed,
    membersForWallets: async (wallets) => {
      state.lookups.push([...wallets]);
      if (state.membersHang) return new Promise(() => {});
      if (state.membersFail)
        throw new Error(`Failed query\nparams: ${wallets.join(",")}`);
      return new Map(
        wallets.flatMap((address) => {
          const found = state.members.get(address);
          return found ? [[address, found] as const] : [];
        })
      );
    },
    connectionCounts: async (memberIds) => {
      state.counted.push([...memberIds]);
      if (state.countsFail)
        throw new Error(`Failed query\nparams: ${memberIds.join(",")}`);
      return new Map(
        memberIds.map((id) => [id, state.connections.get(id) ?? 0])
      );
    },
    now: () => state.time,
    readTimeoutMs: 50,
  });
  return { state, live, directory };
}

describe("the times", () => {
  test("owners and every count again each minute, the database gets three seconds", () => {
    expect(OWNERS_REFRESH_MS).toBe(60_000);
    // The counts themselves move only with the database's 10-minute marks
    // (connections.ts): this is how soon after a mark a server shows it.
    expect(CONNECTION_COUNTS_REFRESH_MS).toBe(60_000);
    expect(CONNECTION_COUNTS_RETRY_MS).toBe(15_000);
    expect(DIRECTORY_READ_TIMEOUT_MS).toBe(3_000);
  });
});

describe("who owns the live tokens", () => {
  test("a token's owner is the member whose wallet its state names, and whose row has its number", async () => {
    const w = world();
    w.live("lena", 7, { pulls: 2 });
    w.live("mira", 12);
    const owners = await w.directory.owners();
    expect(owners).toEqual({
      members: new Map([
        [7, member("lena")],
        [12, member("mira")],
      ]),
      // lena has pulled: her profile is public. mira hasn't.
      pulled: new Set([member("lena")]),
      unconfirmed: new Set(),
    });
    // One lookup for every listed owner's wallet.
    expect(w.state.lookups).toEqual([[wallet("lena"), wallet("mira")]]);
    expect(errors).toEqual([]);
  });

  test("a wallet that is no member's: the token is unconfirmed, and nobody is its owner", async () => {
    const w = world();
    w.live("lena", 7);
    // TT 9 was made for a wallet Bench has no member for.
    w.state.listed!.push({ number: 9, mint: mint(9), owner: wallet("ghost") });
    w.state.seen!.push({ number: 9, mint: mint(9), pulls: 3 });
    const owners = await w.directory.owners();
    expect(owners).toEqual({
      members: new Map([[7, member("lena")]]),
      // Its pulls make nobody's profile public.
      pulled: new Set(),
      unconfirmed: new Set([9]),
    });
  });

  test("a member whose row has another number than the token on the chain: unconfirmed", async () => {
    const w = world();
    // The chain says TT 9 belongs to kiko's wallet; kiko's row says 31.
    w.live("kiko", 9, { rowNumber: 31, pulls: 1 });
    w.live("lena", 7);
    const owners = await w.directory.owners();
    expect(owners?.members).toEqual(new Map([[7, member("lena")]]));
    expect(owners?.unconfirmed).toEqual(new Set([9]));
    expect(owners?.pulled).toEqual(new Set());
    // And no count is shown for it.
    expect(await w.directory.connections()).toEqual(new Map([[7, 0]]));
  });

  test("a number or a wallet listed twice confirms nobody", async () => {
    const w = world();
    w.live("lena", 7);
    w.live("mira", 12);
    // The program gives each number and each wallet one token. A second
    // token with lena's number, and a second token for mira's wallet:
    w.state.members.set(wallet("jonas"), {
      id: member("jonas"),
      tokenNumber: 7,
    });
    w.state.listed!.push(
      { number: 7, mint: "mint-7b", owner: wallet("jonas") },
      { number: 40, mint: mint(40), owner: wallet("mira") }
    );
    w.state.seen!.push(
      { number: 7, mint: "mint-7b", pulls: 0 },
      { number: 40, mint: mint(40), pulls: 0 }
    );
    const owners = await w.directory.owners();
    expect(owners?.members).toEqual(new Map());
    expect(owners?.unconfirmed).toEqual(new Set([7, 12, 40]));
  });

  test("a token of the snapshot that the lookup hasn't seen yet is unconfirmed until it has", async () => {
    const w = world();
    w.live("lena", 7);
    await w.directory.owners();
    // TT 12 launches: the snapshot shows it within seconds.
    w.live("mira", 12, { pulls: 1 });
    w.state.time += 5_000;
    expect(await w.directory.owners()).toEqual({
      members: new Map([[7, member("lena")]]),
      pulled: new Set(),
      unconfirmed: new Set([12]),
    });
    expect(w.state.lookups).toHaveLength(1);
    // A minute after the first lookup the owners are looked up again.
    w.state.time += 55_000;
    expect(await w.directory.owners()).toEqual({
      members: new Map([
        [7, member("lena")],
        [12, member("mira")],
      ]),
      pulled: new Set([member("mira")]),
      unconfirmed: new Set(),
    });
    expect(w.state.lookups).toHaveLength(2);
  });

  test("a pull makes its owner's profile public with the next snapshot, without a new lookup", async () => {
    const w = world();
    w.live("lena", 7);
    expect((await w.directory.owners())?.pulled).toEqual(new Set());
    w.state.seen = [{ number: 7, mint: mint(7), pulls: 1 }];
    w.state.time += 5_000;
    expect((await w.directory.owners())?.pulled).toEqual(
      new Set([member("lena")])
    );
    expect(w.state.lookups).toHaveLength(1);
  });

  test("a snapshot's token that doesn't match the lookup's by number is unconfirmed", async () => {
    const w = world();
    w.live("lena", 7);
    // The same mint under another number: not the token the lookup saw.
    w.state.seen = [{ number: 8, mint: mint(7), pulls: 0 }];
    expect(await w.directory.owners()).toEqual({
      members: new Map(),
      pulled: new Set(),
      unconfirmed: new Set([8]),
    });
  });

  test("the owners are looked up at most once a minute, however many ask", async () => {
    const w = world();
    w.live("lena", 7);
    const start = w.state.time;
    for (let i = 0; i < 100; i++) await w.directory.owners();
    await Promise.all(Array.from({ length: 100 }, () => w.directory.owners()));
    expect(w.state.lookups).toHaveLength(1);
    w.state.time = start + 59_999;
    await w.directory.owners();
    expect(w.state.lookups).toHaveLength(1);
    w.state.time = start + 60_000;
    await w.directory.owners();
    expect(w.state.lookups).toHaveLength(2);
  });

  test("without a snapshot or a list there are no owners", async () => {
    const w = world();
    w.live("lena", 7);
    w.state.seen = null;
    expect(await w.directory.owners()).toBeNull();
    expect(await w.directory.connections()).toBeNull();

    const other = world();
    other.live("lena", 7);
    other.state.listed = null;
    expect(await other.directory.owners()).toBeNull();
    // The list's own failure is logged where the list is read.
    expect(errors).toEqual([]);
  });

  test("a database that can't be read: no owners, logged once a minute as a code, and nothing of the error", async () => {
    const w = world();
    w.live("lena", 7);
    w.state.membersFail = true;
    for (let i = 0; i < 50; i++) expect(await w.directory.owners()).toBeNull();
    expect(await w.directory.connections()).toBeNull();
    expect(errors).toEqual(["[market] owners: unreadable"]);
    expect(w.state.lookups).toHaveLength(1);
    w.state.time += 60_000;
    expect(await w.directory.owners()).toBeNull();
    expect(errors).toEqual([
      "[market] owners: unreadable",
      "[market] owners: unreadable",
    ]);
    // And back.
    w.state.membersFail = false;
    w.state.time += 60_000;
    expect((await w.directory.owners())?.members).toEqual(
      new Map([[7, member("lena")]])
    );
    expect(errors.join("\n")).not.toContain("wallet-of");
  });

  test("owners that were found stand while the database can't be read: an owner never changes", async () => {
    const w = world();
    w.live("lena", 7);
    await w.directory.owners();
    w.state.membersFail = true;
    // Hours later, and a pull since.
    w.state.seen = [{ number: 7, mint: mint(7), pulls: 1 }];
    w.state.time += 3 * 60 * 60_000;
    expect(await w.directory.owners()).toEqual({
      members: new Map([[7, member("lena")]]),
      pulled: new Set([member("lena")]),
      unconfirmed: new Set(),
    });
    expect(errors).toEqual(["[market] owners: unreadable"]);
  });

  test("a database that hangs counts as failed after the timeout", async () => {
    const w = world();
    w.live("lena", 7);
    w.state.membersHang = true;
    const started = Date.now();
    expect(await w.directory.owners()).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(errors).toEqual(["[market] owners: unreadable"]);
  });

  test("what comes back holds token numbers and members' ids, and no wallet", async () => {
    const w = world();
    w.live("lena", 7, { pulls: 1 });
    w.live("mira", 12);
    const owners = await w.directory.owners();
    const everything = JSON.stringify({
      members: [...owners!.members],
      pulled: [...owners!.pulled],
      unconfirmed: [...owners!.unconfirmed],
    });
    expect(everything).not.toContain("wallet-of");
    expect(everything).not.toContain("mint-");
  });
});

describe("how many people each owner is connected with", () => {
  test("a count for every token whose owner is confirmed, by token number", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    w.live("mira", 12, { connections: 3 });
    w.live("jonas", 31);
    w.state.listed!.push({ number: 9, mint: mint(9), owner: wallet("ghost") });
    w.state.seen!.push({ number: 9, mint: mint(9), pulls: 0 });
    expect(await w.directory.connections()).toEqual(
      new Map([
        [7, 12],
        [12, 3],
        // An owner without a connection has a count: 0.
        [31, 0],
        // TT 9's owner isn't confirmed: no entry.
      ])
    );
    // One read, for the three confirmed owners.
    expect(w.state.counted).toEqual([
      [member("lena"), member("mira"), member("jonas")],
    ]);
  });

  test("no confirmed owner: no count and no read", async () => {
    const w = world();
    expect(await w.directory.connections()).toEqual(new Map());
    w.state.listed!.push({ number: 9, mint: mint(9), owner: wallet("ghost") });
    w.state.seen!.push({ number: 9, mint: mint(9), pulls: 0 });
    w.state.time += 60_000;
    expect(await w.directory.connections()).toEqual(new Map());
    expect(w.state.counted).toEqual([]);
  });

  test("every count is read again a minute after the last full read, and not before", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    w.live("mira", 12, { connections: 3 });
    const start = w.state.time;
    expect(await w.directory.connections()).toEqual(
      new Map([
        [7, 12],
        [12, 3],
      ])
    );
    // The database gives other figures from now on (a mark has passed).
    w.state.connections.set(member("lena"), 13);
    w.state.connections.set(member("mira"), 4);
    for (const seconds of [1, 15, 30, 59]) {
      w.state.time = start + seconds * 1_000;
      expect(await w.directory.connections()).toEqual(
        new Map([
          [7, 12],
          [12, 3],
        ])
      );
    }
    w.state.time = start + CONNECTION_COUNTS_REFRESH_MS - 1;
    expect((await w.directory.connections())?.get(7)).toBe(12);
    expect(w.state.counted).toHaveLength(1);
    w.state.time = start + CONNECTION_COUNTS_REFRESH_MS;
    expect(await w.directory.connections()).toEqual(
      new Map([
        [7, 13],
        [12, 4],
      ])
    );
    expect(w.state.counted).toHaveLength(2);
    expect(w.state.counted[1]).toEqual([member("lena"), member("mira")]);
  });

  test("a new token's count is read when it is first seen, and only its own", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    const start = w.state.time;
    // The owners are looked up now; the counts are first asked for half a
    // minute later, so the two fall due at different moments.
    await w.directory.owners();
    w.state.time = start + 30_000;
    await w.directory.connections();
    // The database gives another figure for lena from now on, and TT 12
    // goes live.
    w.state.connections.set(member("lena"), 13);
    w.live("mira", 12, { connections: 3 });
    // A minute after the first lookup the owners are looked up again and
    // mira is seen. Only her count is read: lena's isn't due.
    w.state.time = start + OWNERS_REFRESH_MS;
    expect(await w.directory.connections()).toEqual(
      new Map([
        [7, 12],
        [12, 3],
      ])
    );
    expect(w.state.counted).toEqual([[member("lena")], [member("mira")]]);
    // Nothing more is read until the minute since the full read is over.
    w.state.time = start + 30_000 + CONNECTION_COUNTS_REFRESH_MS - 1;
    await w.directory.connections();
    expect(w.state.counted).toHaveLength(2);
    w.state.time = start + 30_000 + CONNECTION_COUNTS_REFRESH_MS;
    expect(await w.directory.connections()).toEqual(
      new Map([
        [7, 13],
        [12, 3],
      ])
    );
    expect(w.state.counted[2]).toEqual([member("lena"), member("mira")]);
  });

  test("however many ask at once, one read", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    const answers = await Promise.all(
      Array.from({ length: 100 }, () => w.directory.connections())
    );
    for (const answer of answers) expect(answer).toEqual(new Map([[7, 12]]));
    expect(w.state.counted).toHaveLength(1);
  });

  test("counts that can't be read: none at first, tried again after 15 seconds, logged once per read", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    const start = w.state.time;
    w.state.countsFail = true;
    for (let i = 0; i < 50; i++)
      expect(await w.directory.connections()).toBeNull();
    expect(w.state.counted).toHaveLength(1);
    expect(errors).toEqual(["[market] connections: unreadable"]);
    w.state.time = start + CONNECTION_COUNTS_RETRY_MS - 1;
    expect(await w.directory.connections()).toBeNull();
    expect(w.state.counted).toHaveLength(1);
    w.state.time = start + CONNECTION_COUNTS_RETRY_MS;
    expect(await w.directory.connections()).toBeNull();
    expect(w.state.counted).toHaveLength(2);
    w.state.countsFail = false;
    w.state.time = start + 2 * CONNECTION_COUNTS_RETRY_MS;
    expect(await w.directory.connections()).toEqual(new Map([[7, 12]]));
    expect(errors.join("\n")).not.toContain("id-of");
  });

  test("the last counts stand while the database can't be read", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    const start = w.state.time;
    await w.directory.connections();
    w.state.countsFail = true;
    w.state.connections.set(member("lena"), 13);
    w.state.time = start + CONNECTION_COUNTS_REFRESH_MS;
    expect(await w.directory.connections()).toEqual(new Map([[7, 12]]));
    expect(errors).toEqual(["[market] connections: unreadable"]);
    w.state.countsFail = false;
    w.state.time += CONNECTION_COUNTS_RETRY_MS;
    expect(await w.directory.connections()).toEqual(new Map([[7, 13]]));
  });

  test("a clock that was set back doesn't keep old counts alive", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    await w.directory.connections();
    w.state.connections.set(member("lena"), 13);
    w.state.time -= 60 * 60_000;
    expect(await w.directory.connections()).toEqual(new Map([[7, 13]]));
  });

  test("an owner who is no longer among the tokens is no longer counted", async () => {
    const w = world();
    w.live("lena", 7, { connections: 12 });
    w.live("mira", 12, { connections: 3 });
    const start = w.state.time;
    await w.directory.connections();
    // The snapshot leaves TT 12 out (an account of its it couldn't read).
    w.state.seen = w.state.seen!.filter((token) => token.number !== 12);
    w.state.time = start + CONNECTION_COUNTS_REFRESH_MS;
    expect(await w.directory.connections()).toEqual(new Map([[7, 12]]));
    expect(w.state.counted[1]).toEqual([member("lena")]);
  });
});
